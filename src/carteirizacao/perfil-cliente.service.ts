import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CarteirizacaoErpRepository, diaCuiaba } from './carteirizacao.erp.repository';
import { CarteirizacaoPrismaRepository } from './carteirizacao.prisma.repository';
import { CarteirizacaoSqlServerRepository } from './carteirizacao.sqlserver.repository';
import { CarteirizacaoService } from './carteirizacao.service';
import { hojeCuiabaYmd } from '../orcamento/orcamento.prisma.repository';
import { inicioDia, pct, somarDias } from './supervisao.indicadores';
import { ehGestaoVendas } from './papel';
import { nivelWhatsapp } from './evidencia-whatsapp';
import { CORTES_PERFIL, mesesAntes, montarPerfil, NegociacaoPerfil, RotuloPerfil, VendasCliente } from './perfil-cliente';

/** Maior janela aceita no recálculo manual. */
const JANELA_MAX_DIAS = 180;

export interface ResultadoPerfil {
  janela: { de: string; ate: string };
  clientes: number;
  resumo: Record<RotuloPerfil | 'sem_rotulo', number>;
}

/**
 * Cálculo diário do perfil do cliente pelos orçamentos (só a gestão lê): junta o funil do Celta e da
 * intranet dos últimos `janelaDias`, as marcas de substituição (negociação = orçamento não substituído),
 * os itens cotados, a venda do atacado no BI, os motivos apontados e a conversa do WhatsApp, e regrava
 * `ven_cliente_perfil_orcamento` inteira. ERP ou BI fora: lança sem gravar e o perfil anterior fica.
 */
@Injectable()
export class PerfilClienteService {
  private readonly logger = new Logger(PerfilClienteService.name);

  constructor(
    private readonly erp: CarteirizacaoErpRepository,
    private readonly overlay: CarteirizacaoPrismaRepository,
    private readonly sql: CarteirizacaoSqlServerRepository,
    private readonly carteirizacao: CarteirizacaoService,
  ) {}

  /** Lista do perfil guardado para a aba Carteira da Gestão (filtro por rótulo é feito na tela). Só gestão. */
  async listar(usuarioId: string | undefined) {
    await this.exigirGestao(usuarioId);
    const linhas = await this.overlay.perfis();
    const resumo: ResultadoPerfil['resumo'] = { SO_COTA: 0, NAO_RESPONDE: 0, COMPRA_POUCO: 0, sem_rotulo: 0 };
    for (const l of linhas) resumo[(l.rotulo as RotuloPerfil | null) ?? 'sem_rotulo']++;
    const l0 = linhas[0];
    return {
      calculado_em: l0?.calculado_em ?? null,
      janela: l0 ? { de: ymd(l0.janela_de), ate: ymd(l0.janela_ate) } : null,
      resumo,
      clientes: linhas.map(linhaPerfil),
    };
  }

  /** Perfil completo de um cliente (motivos, WhatsApp, negociações não ganhas e grupos). Só gestão. */
  async detalhe(usuarioId: string | undefined, cli: number) {
    await this.exigirGestao(usuarioId);
    const l = await this.overlay.perfil(cli);
    if (!l) throw new NotFoundException(`Cliente ${cli} sem perfil no último cálculo.`);
    return { ...linhaPerfil(l), motivos: l.motivos, whatsapp: l.whatsapp, nao_ganhas: l.nao_ganhas, grupos: l.grupos };
  }

  /** Recálculo manual (POST gestao/perfil-clientes/recalcular); `gravar: false` só confere. Só gestão. */
  async recalcular(usuarioId: string | undefined, op: { de?: string; ate?: string; gravar?: boolean }) {
    await this.exigirGestao(usuarioId);
    for (const d of [op.de, op.ate]) {
      if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new BadRequestException('Data inválida: use AAAA-MM-DD.');
    }
    const ate = op.ate || hojeCuiabaYmd();
    const de = op.de || somarDias(ate, -CORTES_PERFIL.janelaDias);
    if (de > ate) throw new BadRequestException('A data inicial vem depois da final.');
    // a regravação apaga o perfil em vigor: janela vazia ou longa demais não passa
    if (de < somarDias(ate, -JANELA_MAX_DIAS)) throw new BadRequestException(`Janela de no máximo ${JANELA_MAX_DIAS} dias.`);
    return this.calcular({ de, ate, gravar: op.gravar });
  }

  private async exigirGestao(usuarioId: string | undefined) {
    const u = await this.overlay.usuarioVendas(usuarioId);
    if (!u) throw new ForbiddenException('Usuário não identificado: entre de novo na intranet e tente outra vez.');
    if (!ehGestaoVendas(u)) throw new ForbiddenException('Só a supervisão e a gerência veem o perfil do cliente.');
  }

  async calcular(op: { de?: string; ate?: string; gravar?: boolean } = {}): Promise<ResultadoPerfil> {
    const ate = op.ate ?? hojeCuiabaYmd();
    const de = op.de ?? somarDias(ate, -CORTES_PERFIL.janelaDias);
    const gravar = op.gravar ?? true;
    const desdeInstante = inicioDia(de);
    const desde6m = mesesAntes(ate, CORTES_PERFIL.grupoCompraMeses);

    const [intranet, todosIntranet, marcas, pessoa, motivos, vendasBi, carteira] = await Promise.all([
      this.carteirizacao.orcamentosIntranetAtacado(de, ate),
      // Datas dos substituídos da intranet (o funil da intranet já vem sem eles).
      this.overlay.orcamentosParaSubstituicao(desdeInstante),
      this.overlay.marcasSubstituicao(),
      this.erp.pessoas(),
      this.overlay.motivosPorChave(desdeInstante),
      this.sql.vendasClienteProdutoDia(desde6m),
      this.carteirizacao.snapshotCarteira(),
    ]);

    // Só orçamento com a janela de venda (emissão + vendaDias) já vencida: antes disso ainda não perdeu.
    // Rascunho da intranet nunca chegou ao cliente e não é negociação. Os substituídos ficam: as datas
    // deles abrem a negociação.
    const funil = await this.erp.orcamentosComFechamento(
      de,
      somarDias(ate, -CORTES_PERFIL.vendaDias),
      3,
      intranet.filter((o) => o.status !== 'RASCUNHO'),
      new Set(),
    );

    // Primeiro dia de cada negociação = menor emissão da cadeia orcamento → substituto.
    const emissaoDe = new Map<number, string>();
    for (const o of todosIntranet) if (o.celta_orcamento == null) emissaoDe.set(-o.numero, diaCuiaba(o.created_at));
    for (const o of funil) emissaoDe.set(o.orcamento, o.emissao_ymd);
    const substitutoDe = new Map(marcas.map((m) => [m.orcamento, m.substituto]));
    const primeiroDia = new Map<number, string>();
    for (const [chave, dia] of emissaoDe) {
      let fim = chave;
      const vistos = new Set<number>();
      while (substitutoDe.has(fim) && !vistos.has(fim)) vistos.add(fim), (fim = substitutoDe.get(fim)!);
      if (fim !== chave && (!primeiroDia.has(fim) || dia < primeiroDia.get(fim)!)) primeiroDia.set(fim, dia);
    }

    const negs = funil.filter((o) => !substitutoDe.has(o.orcamento));
    const statusIntranet = new Map(intranet.map((o) => [o.id, o.status]));
    const clis = [...new Set(negs.map((o) => o.cli_codigo))];
    const [itensCelta, itensIntranet, mensagens] = await Promise.all([
      this.erp.itensOrcamentosCeltaComValor(negs.filter((o) => o.origem === 'CELTA').map((o) => o.orcamento)),
      this.overlay.itensOrcamentosIntranet(negs.filter((o) => o.intranet_id).map((o) => o.intranet_id!)),
      this.overlay.mensagensWhatsappDesde(desdeInstante, clis),
    ]);

    // Venda do cliente casada pelo nome do cadastro (dois cadastros do mesmo cliente contam juntos).
    const vendasPessoa = new Map<string | number, VendasCliente>();
    const liquidoPro = new Map<number, number>();
    for (const v of vendasBi) {
      const quem = pessoa(v.cli_codigo);
      const porPro = vendasPessoa.get(quem) ?? vendasPessoa.set(quem, new Map()).get(quem)!;
      (porPro.get(v.pro_codigo) ?? porPro.set(v.pro_codigo, []).get(v.pro_codigo)!).push(v.dia);
      if (v.dia <= ate) liquidoPro.set(v.pro_codigo, (liquidoPro.get(v.pro_codigo) ?? 0) + v.liquido);
    }

    const porCli = new Map<number, NegociacaoPerfil[]>();
    const nomeFunil = new Map<number, string | null>();
    const cotados = new Set<number>();
    for (const o of negs) {
      const itens = (o.origem === 'CELTA' ? itensCelta.get(o.orcamento) : itensIntranet.get(o.intranet_id!)) ?? [];
      itens.forEach((i) => cotados.add(i.pro_codigo));
      const emissao = o.emissao_ymd;
      const primeiro = primeiroDia.get(o.orcamento);
      nomeFunil.set(o.cli_codigo, o.cli_nome);
      (porCli.get(o.cli_codigo) ?? porCli.set(o.cli_codigo, []).get(o.cli_codigo)!).push({
        orcamento: o.orcamento,
        origem: o.origem,
        numero: o.origem === 'CELTA' ? o.orcamento : o.numero_intranet!,
        emissao,
        primeiro_dia: primeiro && primeiro < emissao ? primeiro : emissao,
        total: o.total,
        nota: o.origem === 'CELTA' ? o.nota : statusIntranet.get(o.intranet_id!) === 'FECHADO',
        itens: itens.map((i) => ({ pro_codigo: i.pro_codigo, total: i.total })),
        motivo: motivos.get(o.orcamento) ?? null,
        // Celta só tem o dia da emissão: conta do começo do dia em Cuiabá.
        whatsapp: nivelWhatsapp(mensagens.get(o.cli_codigo) ?? [], o.origem === 'CELTA' ? inicioDia(emissao) : o.emissao),
      });
    }

    const grupoDe = await this.erp.gruposDosProdutos([...cotados, ...liquidoPro.keys()]);
    const liquidoGrupo = new Map<string, number>();
    for (const [pro, v] of liquidoPro) {
      const g = grupoDe.get(pro);
      if (g) liquidoGrupo.set(g, (liquidoGrupo.get(g) ?? 0) + v);
    }
    const topGrupos = new Set(
      [...liquidoGrupo].sort((a, b) => b[1] - a[1]).slice(0, CORTES_PERFIL.gruposTop).map(([g]) => g),
    );

    const cadastro = new Map(carteira.map((c) => [c.cli_codigo, c]));
    const calculado_em = new Date();
    const resumo: ResultadoPerfil['resumo'] = { SO_COTA: 0, NAO_RESPONDE: 0, COMPRA_POUCO: 0, sem_rotulo: 0 };
    const linhas: Prisma.ven_cliente_perfil_orcamentoCreateManyInput[] = [];
    for (const [cli, lista] of porCli) {
      const p = montarPerfil(lista, vendasPessoa.get(pessoa(cli)) ?? new Map(), grupoDe, topGrupos, ate);
      resumo[p.rotulo ?? 'sem_rotulo']++;
      const c = cadastro.get(cli);
      linhas.push({
        cli_codigo: cli,
        cli_nome: c?.cli_nome ?? nomeFunil.get(cli) ?? null,
        rep_codigo: c?.rep_codigo ?? null,
        rep_nome: c?.rep_nome ?? null,
        janela_de: new Date(`${de}T00:00:00Z`),
        janela_ate: new Date(`${ate}T00:00:00Z`),
        negociacoes: p.negociacoes,
        ganhas: p.ganhas,
        valor_cotado: p.valor_cotado,
        valor_fechado: p.valor_fechado,
        rotulo: p.rotulo,
        motivos: p.motivos,
        whatsapp: p.whatsapp,
        nao_ganhas: p.nao_ganhas as unknown as Prisma.InputJsonValue,
        grupos: p.grupos as unknown as Prisma.InputJsonValue,
        calculado_em,
      });
    }

    if (gravar) await this.overlay.gravarPerfis(linhas);
    this.logger.log(
      `Perfil do cliente ${de}..${ate}: ${linhas.length} clientes, ${negs.length} negociações, ${JSON.stringify(resumo)}${gravar ? '' : ' (sem gravar)'}.`,
    );
    return { janela: { de, ate }, clientes: linhas.length, resumo };
  }
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

type LinhaGuardada = {
  cli_codigo: number; cli_nome: string | null; rep_codigo: number | null; rep_nome: string | null;
  negociacoes: number; ganhas: number; valor_cotado: Prisma.Decimal; valor_fechado: Prisma.Decimal; rotulo: string | null;
};

/** Linha da lista: valores em número e as duas taxas calculadas na leitura. */
function linhaPerfil(l: LinhaGuardada) {
  const valor_cotado = Number(l.valor_cotado);
  const valor_fechado = Number(l.valor_fechado);
  return {
    cli_codigo: l.cli_codigo,
    cli_nome: l.cli_nome,
    rep_codigo: l.rep_codigo,
    rep_nome: l.rep_nome,
    negociacoes: l.negociacoes,
    ganhas: l.ganhas,
    taxa_fechamento_pct: pct(l.ganhas, l.negociacoes),
    valor_cotado,
    valor_fechado,
    valor_fechado_pct: pct(valor_fechado, valor_cotado),
    rotulo: l.rotulo as RotuloPerfil | null,
  };
}
