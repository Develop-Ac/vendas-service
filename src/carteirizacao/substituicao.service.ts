import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { CarteirizacaoErpRepository, diaCuiaba } from './carteirizacao.erp.repository';
import { CarteirizacaoPrismaRepository } from './carteirizacao.prisma.repository';
import { OrcamentoService } from '../orcamento/orcamento.service';
import { hojeCuiabaYmd, MarcaSubstituido } from '../orcamento/orcamento.prisma.repository';
import { somarDias } from './supervisao.indicadores';
import { ehGestaoVendas } from './papel';
import { OrcRegra, reconciliar, substituicoes } from './substituicao';

/** Dias relidos a cada execução depois da primeira (a primeira lê o histórico inteiro da intranet). */
const JANELA_DIAS = 15;
/** Fatia de datas por leitura do funil do Celta (o teto da erp-firebird-api é 20 mil linhas). */
const FATIA_DIAS = 30;
const LOTE = 200;
const ABERTOS = new Set(['RASCUNHO', 'ENVIADO', 'ADIADO']);

type Situacao = 'enviado' | 'rascunho' | 'com_motivo' | 'fechado' | 'celta';

export interface ResultadoReclassificacao {
  desde: string;
  marcados: Record<Situacao, number>;
  desfeitos: number;
  motivos_descartados: number;
}

/**
 * Rotina diária que marca como SUBSTITUIDO o orçamento que o mesmo cliente orçou de novo (regra em
 * `substituicao.ts`) e desfaz as marcas da rotina que a regra não aponta mais. Lê a intranet e o funil
 * do Celta, grava pelo OrcamentoService (dono do status e dos avisos). Também descarta o motivo da fila
 * dos orçamentos do Celta que fecharam com nota própria.
 */
@Injectable()
export class SubstituicaoService {
  private readonly logger = new Logger(SubstituicaoService.name);

  constructor(
    private readonly erp: CarteirizacaoErpRepository,
    private readonly overlay: CarteirizacaoPrismaRepository,
    private readonly orcamentos: OrcamentoService,
  ) {}

  /** Reexecução manual (POST /carteirizacao/orcamentos/substituicao): só supervisão e gerência. */
  async reexecutar(usuarioId: string | undefined, desdeYmd?: string) {
    const u = await this.overlay.usuarioVendas(usuarioId);
    if (!u) throw new ForbiddenException('Usuário não identificado: entre de novo na intranet e tente outra vez.');
    if (!ehGestaoVendas(u)) throw new ForbiddenException('Só a supervisão e a gerência reclassificam os orçamentos.');
    if (desdeYmd && !/^\d{4}-\d{2}-\d{2}$/.test(desdeYmd)) throw new BadRequestException('Data inválida: use AAAA-MM-DD.');
    // Antes do primeiro orçamento da intranet não há o que reclassificar: o início do histórico é o piso.
    const primeiro = desdeYmd ? await this.overlay.primeiroOrcamentoEm() : null;
    const piso = primeiro ? diaCuiaba(primeiro) : null;
    return this.reclassificar(desdeYmd && piso && desdeYmd < piso ? piso : desdeYmd || undefined);
  }

  async reclassificar(desdeYmd?: string): Promise<ResultadoReclassificacao> {
    const hoje = hojeCuiabaYmd();
    const marcas = await this.overlay.marcasSubstituicao();
    let desde = desdeYmd;
    if (!desde) {
      const primeiro = marcas.some((m) => m.origem === 'ROTINA') ? null : await this.overlay.primeiroOrcamentoEm();
      desde = primeiro ? diaCuiaba(primeiro) : somarDias(hoje, -JANELA_DIAS);
    }

    const fatias: Array<[string, string]> = [];
    for (let ini = desde; ini <= hoje; ini = somarDias(ini, FATIA_DIAS)) {
      const fim = somarDias(ini, FATIA_DIAS - 1);
      fatias.push([ini, fim < hoje ? fim : hoje]);
    }
    const desdeInstante = new Date(`${desde}T00:00:00-04:00`);
    const [intranet, pessoa, comMotivo, cancelados] = await Promise.all([
      this.overlay.orcamentosParaSubstituicao(desdeInstante),
      this.erp.pessoas(),
      this.overlay.orcamentosComDesfecho(),
      this.overlay.canceladosDesde(desdeInstante),
    ]);
    // Uma fatia por vez: cada leitura são 3 consultas pesadas na erp-firebird-api.
    const celta: Awaited<ReturnType<CarteirizacaoErpRepository['orcamentosComFechamento']>> = [];
    for (const [de, ate] of fatias) celta.push(...(await this.erp.orcamentosComFechamento(de, ate, 3, [])));

    const marcaDe = new Map(marcas.map((m) => [m.orcamento, m]));
    const tresDiasAtras = somarDias(hoje, -3);
    const porCelta = new Map(intranet.filter((o) => o.celta_orcamento != null).map((o) => [o.celta_orcamento!, o]));
    // Linha da intranet de cada chave (para orcamento_id/substituto_id e a guarda de status).
    const linha = new Map<number, { id: string; status: string }>();
    const situacao = new Map<number, Situacao>();
    const orcs: OrcRegra[] = [];

    const daIntranet = (chave: number, o: (typeof intranet)[number], nota: boolean) => {
      // Já substituído: a regra reavalia como se não estivesse marcado.
      const status = o.status === 'SUBSTITUIDO' ? marcaDe.get(chave)?.status_anterior ?? o.status : o.status;
      const dia = diaCuiaba(o.created_at);
      const motivo = (status === 'PERDIDO' && !!o.desfecho_motivo) || comMotivo.has(chave);
      linha.set(chave, { id: o.id, status });
      situacao.set(
        chave,
        motivo || status === 'ADIADO' ? 'com_motivo' : status === 'RASCUNHO' ? 'rascunho' : status === 'FECHADO' ? 'fechado' : 'enviado',
      );
      orcs.push({
        chave,
        pessoa: pessoa(o.cli_codigo),
        dia,
        instante: o.created_at.getTime(),
        produtos: o.itens.map((i) => i.pro_codigo),
        substitui: status !== 'RASCUNHO' && status !== 'CANCELADO',
        elegivel: !nota && (ABERTOS.has(status) || motivo || (status === 'FECHADO' && dia < tresDiasAtras)),
      });
    };

    for (const o of intranet) if (o.celta_orcamento == null) daIntranet(-o.numero, o, false);

    const digitados: typeof celta = [];
    const vistos = new Set<number>();
    for (const c of celta) {
      if (vistos.has(c.orcamento)) continue;
      vistos.add(c.orcamento);
      const o = porCelta.get(c.orcamento);
      if (o) daIntranet(c.orcamento, o, c.nota);
      else digitados.push(c);
    }

    // Itens do Celta digitado só de quem tem 2 ou mais orçamentos da mesma pessoa no universo.
    const porPessoa = new Map<string | number, number>();
    for (const o of orcs) porPessoa.set(o.pessoa, (porPessoa.get(o.pessoa) ?? 0) + 1);
    for (const c of digitados) porPessoa.set(pessoa(c.cli_codigo), (porPessoa.get(pessoa(c.cli_codigo)) ?? 0) + 1);
    const itens = await this.erp.itensOrcamentosCelta(
      digitados.filter((c) => (porPessoa.get(pessoa(c.cli_codigo)) ?? 0) >= 2).map((c) => c.orcamento),
    );
    for (const c of digitados) {
      situacao.set(c.orcamento, 'celta');
      orcs.push({
        chave: c.orcamento,
        pessoa: pessoa(c.cli_codigo),
        dia: c.emissao_ymd,
        instante: null,
        produtos: itens.get(c.orcamento) ?? [],
        substitui: true,
        elegivel: !c.nota && (comMotivo.has(c.orcamento) || (!c.fechou && c.emissao_ymd < tresDiasAtras)),
      });
    }

    const universo = new Set(orcs.map((o) => o.chave));
    const { marcar, desfazer } = reconciliar(substituicoes(orcs), marcas, universo);
    // Substituto cancelado com o substituído fora do universo: a marca da rotina também se desfaz.
    for (const m of marcas) {
      if (m.origem === 'ROTINA' && !universo.has(m.orcamento) && m.substituto_id && cancelados.has(m.substituto_id)) desfazer.push(m.orcamento);
    }

    const desfeitos = desfazer.length
      ? (await this.orcamentos.restaurarSubstituidos({ orcamento: { in: desfazer }, origem: 'ROTINA' })).length
      : 0;

    const marcados: Record<Situacao, number> = { enviado: 0, rascunho: 0, com_motivo: 0, fechado: 0, celta: 0 };
    for (let i = 0; i < marcar.length; i += LOTE) {
      const lote: MarcaSubstituido[] = marcar.slice(i, i + LOTE).map(([orcamento, substituto]) => ({
        orcamento,
        orcamento_id: linha.get(orcamento)?.id ?? null,
        status_anterior: linha.get(orcamento)?.status ?? null,
        substituto,
        substituto_id: linha.get(substituto)?.id ?? null,
      }));
      try {
        await this.orcamentos.marcarSubstituidos(lote, 'ROTINA');
        for (const m of lote) marcados[situacao.get(m.orcamento)!]++;
      } catch {
        // Algum orçamento mudou de situação no meio: o lote volta e é gravado um a um, pulando só quem mudou.
        for (const m of lote) {
          try {
            await this.orcamentos.marcarSubstituidos([m], 'ROTINA');
            marcados[situacao.get(m.orcamento)!]++;
          } catch (e) {
            this.logger.warn(`Substituído ${m.orcamento} pulado: ${(e as Error).message}`);
          }
        }
      }
    }

    // Nota própria do orçamento do Celta: o motivo da fila deixa de contar.
    const comNota = celta.filter((c) => c.nota && comMotivo.has(c.orcamento)).map((c) => c.orcamento);
    const motivos_descartados = (await this.overlay.descartarMotivos(comNota)).count;

    const r = { desde, marcados, desfeitos, motivos_descartados };
    this.logger.log(
      `Substituídos desde ${desde}: marcados ${JSON.stringify(marcados)}, desfeitos ${desfeitos}, motivos descartados ${motivos_descartados}.`,
    );
    return r;
  }
}
