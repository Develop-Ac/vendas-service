import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { ApontamentoSemResposta } from './sem-resposta';
import { inicioDia } from './supervisao.indicadores';

export interface RegistrarHistoricoInput {
  cli_codigo: number;
  rep_codigo_anterior?: number | null;
  rep_nome_anterior?: string | null;
  rep_codigo_novo?: number | null;
  rep_nome_novo?: string | null;
  acao: string;
  motivo?: string | null;
  usuario_id?: string | null;
  usuario_nome?: string | null;
  lote_id?: string | null;
}

@Injectable()
export class CarteirizacaoPrismaRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Toda a carteira ativa (overlay). Universo pequeno -> carregamos tudo. */
  async listarCarteira() {
    return this.prisma.ven_carteira_cliente.findMany({ where: { trash: 0 } });
  }

  /** Todas as linhas do overlay (inclusive trash=1) — usado na sincronização (diff/reativação). */
  async listarTodos() {
    return this.prisma.ven_carteira_cliente.findMany();
  }

  /** Qtde de clientes na carteira (overlay) de um vendedor. */
  async contarCarteira(rep_codigo: number) {
    return this.prisma.ven_carteira_cliente.count({ where: { rep_codigo, trash: 0 } });
  }

  /** Qtde de clientes na carteira de um conjunto de vendedores (supervisão). */
  async contarCarteiraReps(reps: number[]) {
    if (!reps.length) return 0;
    return this.prisma.ven_carteira_cliente.count({ where: { rep_codigo: { in: reps }, trash: 0 } });
  }

  async obterCliente(cli_codigo: number) {
    return this.prisma.ven_carteira_cliente.findUnique({ where: { cli_codigo } });
  }

  async upsertAtribuicao(params: {
    cli_codigo: number;
    rep_codigo: number | null;
    rep_nome: string | null;
    canal?: string | null;
    origem: string;
    observacao?: string | null;
    atribuido_por?: string | null;
  }) {
    const { cli_codigo, ...rest } = params;
    // Atribuir/confirmar um vendedor encerra qualquer pendência de revisão.
    const limparRevisao = { revisao: 0, revisao_motivo: null, revisao_em: null };
    return this.prisma.ven_carteira_cliente.upsert({
      where: { cli_codigo },
      create: { cli_codigo, ...rest, ...limparRevisao, atribuido_em: new Date(), trash: 0 },
      update: { ...rest, ...limparRevisao, atribuido_em: new Date(), trash: 0 },
    });
  }

  /**
   * Sincronização ERP: cliente saiu do atacado (sumiu da base 2/5). Fica sem vendedor,
   * permanece na carteira (trash=0) e é marcado para revisão aguardando confirmação manual.
   */
  async marcarRevisao(cli_codigo: number, motivo: string) {
    return this.prisma.ven_carteira_cliente.update({
      where: { cli_codigo },
      data: {
        rep_codigo: null,
        rep_nome: null,
        origem: 'SYNC_ERP',
        revisao: 1,
        revisao_motivo: motivo,
        revisao_em: new Date(),
        updated_at: new Date(),
      },
    });
  }

  /**
   * Sincronização ERP: cliente está no atacado (na base) mas sem rep no ERP — zera
   * vendedor e limpa eventual flag de revisão (não saiu do atacado).
   */
  async zerarVendedor(cli_codigo: number) {
    return this.prisma.ven_carteira_cliente.update({
      where: { cli_codigo },
      data: {
        rep_codigo: null,
        rep_nome: null,
        origem: 'SYNC_ERP',
        revisao: 0,
        revisao_motivo: null,
        revisao_em: null,
        updated_at: new Date(),
      },
    });
  }

  /** Remoção lógica (preserva histórico). */
  async removerCliente(cli_codigo: number) {
    return this.prisma.ven_carteira_cliente.update({
      where: { cli_codigo },
      data: { rep_codigo: null, rep_nome: null, trash: 1, updated_at: new Date() },
    });
  }

  async registrarHistorico(input: RegistrarHistoricoInput) {
    return this.prisma.ven_carteira_historico.create({ data: input });
  }

  async registrarHistoricoMuitos(inputs: RegistrarHistoricoInput[]) {
    if (!inputs.length) return { count: 0 };
    return this.prisma.ven_carteira_historico.createMany({ data: inputs });
  }

  async listarHistoricoCliente(cli_codigo: number) {
    return this.prisma.ven_carteira_historico.findMany({
      where: { cli_codigo },
      orderBy: { created_at: 'desc' },
    });
  }

  // -------------------------------------------------------- config vendedor
  async listarConfigs() {
    return this.prisma.ven_carteira_vendedor_config.findMany();
  }

  async getConfig(rep_codigo: number) {
    return this.prisma.ven_carteira_vendedor_config.findUnique({ where: { rep_codigo } });
  }

  async upsertConfig(params: {
    rep_codigo: number;
    rep_nome?: string | null;
    capacidade_max?: number | null;
    canal?: string | null;
    ativo?: boolean;
    meta_faturamento?: number | null;
    observacao?: string | null;
  }) {
    const { rep_codigo, ...rest } = params;
    return this.prisma.ven_carteira_vendedor_config.upsert({
      where: { rep_codigo },
      create: { rep_codigo, ...rest },
      update: { ...rest, updated_at: new Date() },
    });
  }

  // --------------------------------------------------------- metas vendedor
  async listarMetasPeriodo(ano: number, mes: number) {
    return this.prisma.ven_meta_vendedor.findMany({ where: { ano, mes } });
  }

  /**
   * Orçamentos para retornar hoje — do vendedor (`rep`) ou da equipe toda (`rep` null):
   * adiados com retorno hoje ou atrasado e enviados que vencem em até 2 dias.
   * `hoje` é a coluna DATE do dia de Cuiabá (`hojeRetorno()`).
   */
  async orcamentosParaRetornar(rep: number | null, hoje: Date) {
    const ate = new Date(hoje.getTime() + 2 * 86_400_000);
    const rows = await this.prisma.ven_orcamento.findMany({
      where: {
        ...(rep != null ? { rep_codigo: rep } : {}),
        OR: [
          { status: 'ADIADO', retorno_em: { lte: hoje } },
          { status: 'ENVIADO', validade: { gte: hoje, lte: ate } },
        ],
      },
      select: { id: true, numero: true, cli_codigo: true, cli_nome: true, rep_codigo: true, rep_nome: true, total: true, status: true, retorno_em: true, validade: true },
    });
    return rows.map((r) => ({ ...r, total: Number(r.total) }));
  }

  /** Os 8 orçamentos mais recentes do vendedor (painel do vendedor). */
  async ultimosOrcamentos(rep: number) {
    const rows = await this.prisma.ven_orcamento.findMany({
      where: { rep_codigo: rep },
      orderBy: { created_at: 'desc' },
      take: 8,
      select: { id: true, numero: true, cli_nome: true, status: true, total: true, created_at: true },
    });
    return rows.map((r) => ({ ...r, total: Number(r.total) }));
  }

  /** Orçamentos em negociação (ENVIADO dentro da validade) somados por vendedor do orçamento. */
  async emNegociacaoPorRep(hoje: string): Promise<Array<{ rep_codigo: number | null; valor: number; quantidade: number }>> {
    const rows = await this.prisma.ven_orcamento.groupBy({
      by: ['rep_codigo'],
      where: { status: 'ENVIADO', validade: { gte: new Date(`${hoje}T00:00:00Z`) } },
      _sum: { total: true },
      _count: { _all: true },
    });
    return rows.map((r) => ({ rep_codigo: r.rep_codigo, valor: Number(r._sum.total ?? 0), quantidade: r._count._all }));
  }

  /** Orçamentos FECHADOS com desfecho entre `inicio` e `fim` (o mês comissional) — base do quadro dos auxiliares. */
  async orcamentosFechadosNoMes(
    inicio: Date,
    fim: Date,
  ): Promise<Array<{ id: string; numero: number; rep_codigo: number; cli_codigo: number; desfecho_em: Date; total: number }>> {
    const rows = await this.prisma.ven_orcamento.findMany({
      where: { status: 'FECHADO', rep_codigo: { not: null }, desfecho_em: { gte: inicio, lte: fim } },
      select: { id: true, numero: true, rep_codigo: true, cli_codigo: true, desfecho_em: true, total: true },
    });
    return rows.map((r) => ({ ...r, rep_codigo: r.rep_codigo!, desfecho_em: r.desfecho_em!, total: Number(r.total) }));
  }

  /**
   * Orçamentos emitidos no intervalo com motivo de perda apontado, das duas origens: o
   * Perdido/Adiado do editor (`ven_orcamento`) e a fila "Sem desfecho"
   * (`ven_orcamento_desfecho`; nº negativo = orçamento da intranet). Motivo da fila sobre
   * orçamento da intranet que depois fechou ou ganhou motivo pelo editor não entra: vale o
   * do próprio orçamento. `criado` são instantes; `emissao`, datas (coluna DATE).
   * `emitido_em`: instante do orçamento (editor: `created_at`; fila: início do dia da
   * `emissao` em Cuiabá).
   */
  async motivosPerdaEmitidos(criado: { de: Date; ate: Date }, emissao: { de: Date; ate: Date }) {
    // Substituído não é perda: some do quadro pelas duas origens.
    const substituidos = await this.chavesSubstituidas();
    const [editor, fila] = await Promise.all([
      this.prisma.ven_orcamento.findMany({
        where: { desfecho_motivo: { not: null }, status: { not: 'SUBSTITUIDO' }, created_at: { gte: criado.de, lt: criado.ate } },
        select: { numero: true, cli_codigo: true, cli_nome: true, rep_codigo: true, rep_nome: true, total: true, desfecho_motivo: true, created_at: true },
      }),
      this.prisma.ven_orcamento_desfecho.findMany({
        where: {
          emissao: { gte: emissao.de, lt: emissao.ate },
          descartado_em: null,
        },
        select: { orcamento: true, cli_codigo: true, cli_nome: true, rep_codigo: true, rep_nome: true, total: true, motivo: true, emissao: true },
      }).then((r) => r.filter((f) => !substituidos.has(f.orcamento))),
    ]);
    const daIntranet = fila.filter((f) => f.orcamento < 0).map((f) => -f.orcamento);
    const resolvidos = daIntranet.length
      ? await this.prisma.ven_orcamento.findMany({
          where: { numero: { in: daIntranet }, OR: [{ status: 'FECHADO' }, { desfecho_motivo: { not: null } }] },
          select: { numero: true },
        })
      : [];
    const fora = new Set(resolvidos.map((r) => -r.numero));
    return [
      ...editor.map(({ desfecho_motivo, total, created_at, ...o }) => ({
        ...o,
        origem: 'INTRANET' as const,
        total: Number(total),
        motivo: desfecho_motivo!,
        emitido_em: created_at,
      })),
      ...fila
        .filter((f) => !fora.has(f.orcamento))
        .map(({ orcamento, total, emissao: dia, ...f }) => ({
          ...f,
          numero: Math.abs(orcamento),
          origem: orcamento < 0 ? ('INTRANET' as const) : ('CELTA' as const),
          total: Number(total),
          // `emissao` nunca é nula aqui: o filtro do mês exige a data.
          emitido_em: inicioDia(dia!.toISOString().slice(0, 10)),
        })),
    ];
  }

  /** Quando o orçamento da intranet nº `numero` foi enviado ao cliente (null = nunca enviado ou não existe). */
  async enviadoEmIntranet(numero: number): Promise<Date | null> {
    const o = await this.prisma.ven_orcamento.findFirst({ where: { numero }, select: { enviado_em: true } });
    return o?.enviado_em ?? null;
  }

  /**
   * Orçamentos apontados como "Sem resposta" desde `desde`, das duas origens: o editor
   * (`ven_orcamento.desfecho_motivo/desfecho_em`) e a fila (`ven_orcamento_desfecho`,
   * `updated_at`, sem `descartado_em`). Substituído e cancelado não entram; orçamento da
   * intranet marcado pela fila que depois fechou ou ganhou motivo no editor vale pelo editor.
   */
  async apontamentosSemResposta(desde: Date): Promise<ApontamentoSemResposta[]> {
    const substituidos = await this.chavesSubstituidas();
    const [editor, fila] = await Promise.all([
      this.prisma.ven_orcamento.findMany({
        where: { desfecho_motivo: 'SEM_RESPOSTA', status: { notIn: ['SUBSTITUIDO', 'CANCELADO'] }, desfecho_em: { gte: desde } },
        select: { id: true, numero: true, cli_codigo: true, cli_nome: true, rep_codigo: true, rep_nome: true, total: true, desfecho_em: true },
      }),
      this.prisma.ven_orcamento_desfecho.findMany({
        where: { motivo: 'SEM_RESPOSTA', descartado_em: null, updated_at: { gte: desde } },
        select: { orcamento: true, cli_codigo: true, cli_nome: true, rep_codigo: true, rep_nome: true, total: true, updated_at: true },
      }).then((r) => r.filter((f) => !substituidos.has(f.orcamento))),
    ]);
    const daIntranet = fila.filter((f) => f.orcamento < 0).map((f) => -f.orcamento);
    const intranet = daIntranet.length
      ? await this.prisma.ven_orcamento.findMany({
          where: { numero: { in: daIntranet } },
          select: { id: true, numero: true, status: true, desfecho_motivo: true },
        })
      : [];
    const porNumero = new Map(intranet.map((o) => [o.numero, o]));
    const resolvido = (o?: { status: string; desfecho_motivo: string | null }) =>
      !!o && (o.desfecho_motivo != null || ['FECHADO', 'SUBSTITUIDO', 'CANCELADO'].includes(o.status));
    return [
      ...editor.map(({ id, numero, desfecho_em, total, ...o }) => ({
        ...o,
        orcamento: -numero,
        origem: 'INTRANET' as const,
        numero,
        intranet_id: id,
        total: Number(total),
        apontado_em: desfecho_em!,
      })),
      ...fila
        .filter((f) => f.orcamento > 0 || !resolvido(porNumero.get(-f.orcamento)))
        .map(({ orcamento, updated_at, total, ...f }) => ({
          ...f,
          orcamento,
          origem: orcamento < 0 ? ('INTRANET' as const) : ('CELTA' as const),
          numero: Math.abs(orcamento),
          intranet_id: orcamento < 0 ? (porNumero.get(-orcamento)?.id ?? null) : null,
          total: Number(total),
          apontado_em: updated_at,
        })),
    ];
  }

  /** Feriados de um mês (sis_feriados). Retorna os dias do mês (1-31) que são feriado. */
  async diasFeriadosDoMes(ano: number, mes: number): Promise<number[]> {
    const inicio = new Date(Date.UTC(ano, mes - 1, 1));
    const fim = new Date(Date.UTC(ano, mes, 1));
    const rows = await this.prisma.sis_feriados.findMany({
      where: { data: { gte: inicio, lt: fim } },
      select: { data: true },
    });
    return [...new Set(rows.map((r) => new Date(r.data).getUTCDate()))];
  }

  async upsertMeta(params: {
    rep_codigo: number;
    rep_nome?: string | null;
    ano: number;
    mes: number;
    valor_meta: number;
    observacao?: string | null;
    atualizado_por?: string | null;
  }) {
    const { rep_codigo, ano, mes, ...rest } = params;
    return this.prisma.ven_meta_vendedor.upsert({
      where: { rep_codigo_ano_mes: { rep_codigo, ano, mes } },
      create: { rep_codigo, ano, mes, ...rest },
      update: { ...rest, updated_at: new Date() },
    });
  }

  /** Para o seed: insere muitas atribuições de uma vez (ignora as já existentes). */
  async semearMuitos(
    rows: Array<{
      cli_codigo: number;
      rep_codigo: number | null;
      rep_nome: string | null;
      origem: string;
    }>,
  ) {
    if (!rows.length) return { count: 0 };
    return this.prisma.ven_carteira_cliente.createMany({
      data: rows.map((r) => ({ ...r, atribuido_em: new Date(), trash: 0 })),
      skipDuplicates: true,
    });
  }

  // ================================================== fila do dia (fase 1)
  /** Tarefas em andamento (ABERTA/ESCALADA), opcionalmente de um vendedor. */
  async tarefasEmAndamento(rep_codigo?: number) {
    return this.prisma.ven_fila_tarefa.findMany({
      where: {
        status: { in: ['ABERTA', 'ESCALADA'] },
        ...(rep_codigo != null ? { rep_codigo } : {}),
      },
      orderBy: { prazo_em: 'asc' },
    });
  }

  /** Tarefas concluídas a partir de um corte (feedback "fechou sozinha" na tela). */
  async tarefasConcluidasDesde(desde: Date, rep_codigo?: number) {
    return this.prisma.ven_fila_tarefa.findMany({
      where: {
        status: 'CONCLUIDA',
        concluida_em: { gte: desde },
        ...(rep_codigo != null ? { rep_codigo } : {}),
      },
      orderBy: { concluida_em: 'desc' },
    });
  }

  /**
   * Cria as tarefas geradas pela régua. O unique parcial do banco
   * (uq_ven_fila_tarefa_andamento) barra duplicata de cliente em andamento em
   * corrida; aqui o skipDuplicates não cobre índice parcial, então a geração
   * filtra antes por `tarefasEmAndamento`.
   */
  async criarTarefas(
    rows: Array<{
      tipo: string;
      cli_codigo: number;
      cli_nome: string | null;
      rep_codigo: number | null;
      rep_nome: string | null;
      curva: string | null;
      motivo_geracao: string;
      prazo_em: Date;
      rep_titular_codigo?: number | null;
      rep_titular_nome?: string | null;
      delegada_por?: string | null;
      delegada_em?: Date | null;
      cobertura_id?: string | null;
    }>,
  ) {
    if (!rows.length) return { count: 0 };
    return this.prisma.ven_fila_tarefa.createMany({ data: rows });
  }

  async obterTarefa(id: string) {
    return this.prisma.ven_fila_tarefa.findUnique({ where: { id } });
  }

  /** Passa a tarefa a outro vendedor (executor), guardando o titular da carteira. */
  async delegarTarefa(
    id: string,
    data: {
      rep_codigo: number;
      rep_nome: string | null;
      rep_titular_codigo: number | null;
      rep_titular_nome: string | null;
      delegada_por: string | null;
      delegada_em: Date;
      cobertura_id: string | null;
    },
  ) {
    return this.prisma.ven_fila_tarefa.update({ where: { id }, data });
  }

  async concluirTarefa(id: string, sinal: string, quando: Date) {
    return this.prisma.ven_fila_tarefa.update({
      where: { id },
      data: { status: 'CONCLUIDA', concluida_em: quando, conclusao_sinal: sinal },
    });
  }

  async escalarTarefa(id: string) {
    return this.prisma.ven_fila_tarefa.update({
      where: { id },
      data: { status: 'ESCALADA', escalada_em: new Date() },
    });
  }

  async cancelarTarefa(id: string, obs: string) {
    return this.prisma.ven_fila_tarefa.update({
      where: { id },
      data: { status: 'CANCELADA', concluida_em: new Date(), conclusao_obs: obs },
    });
  }

  /** Tarefas escaladas a partir de um corte (o aviso do dia ao supervisor conta todas). */
  async escaladasDesde(desde: Date) {
    return this.prisma.ven_fila_tarefa.findMany({
      where: { escalada_em: { gte: desde } },
      select: { rep_codigo: true, rep_nome: true },
    });
  }

  /** Tarefas em andamento de um cliente (troca de vendedor cancela todas). */
  async tarefasEmAndamentoDoCliente(cli_codigo: number) {
    return this.prisma.ven_fila_tarefa.findMany({
      where: { cli_codigo, status: { in: ['ABERTA', 'ESCALADA'] } },
    });
  }

  // ====================================== retorno de venda perdida
  /** Vendas perdidas com cliente a partir de um corte — candidatas a retorno quando o produto chega. */
  async vendasPerdidasComCliente(desde: Date) {
    return this.prisma.ven_venda_perdida.findMany({
      where: { cli_codigo: { not: null }, created_at: { gte: desde } },
      select: {
        id: true,
        cli_codigo: true,
        pro_codigo: true,
        descricao: true,
        quantidade: true,
        rep_codigo: true,
        created_at: true,
        ven_orcamento: { select: { cli_nome: true } },
      },
    });
  }

  /** Retornos ainda na lista do vendedor (encerrada_em nulo), opcionalmente de um vendedor. */
  async retornosEmAberto(rep_codigo?: number) {
    return this.prisma.ven_venda_perdida_retorno.findMany({
      where: { encerrada_em: null, ...(rep_codigo != null ? { rep_codigo } : {}) },
      orderBy: { prazo_em: 'asc' },
    });
  }

  /** Abertos e os gerados desde o corte (janela da conversão), para a reconciliação diária. */
  async retornosParaReconciliar(desde: Date) {
    return this.prisma.ven_venda_perdida_retorno.findMany({
      where: { OR: [{ encerrada_em: null }, { gerada_em: { gte: desde } }] },
    });
  }

  /** Retornos dos clientes desde o corte — o que bloqueia gerar de novo o mesmo par. */
  async retornosDosClientes(clis: number[], desde: Date) {
    if (!clis.length) return [];
    return this.prisma.ven_venda_perdida_retorno.findMany({
      where: { cli_codigo: { in: clis }, gerada_em: { gte: desde } },
      select: { cli_codigo: true, pro_codigo: true, gerada_em: true, status: true, encerrada_em: true },
    });
  }

  /**
   * Cria os retornos. O único parcial uq_ven_vp_retorno_aberto barra o segundo aberto do par
   * em corrida; a geração filtra antes pelos retornos existentes.
   */
  async criarRetornos(rows: Prisma.ven_venda_perdida_retornoCreateManyInput[]) {
    if (!rows.length) return { count: 0 };
    return this.prisma.ven_venda_perdida_retorno.createMany({ data: rows });
  }

  async atualizarRetorno(id: string, data: Prisma.ven_venda_perdida_retornoUpdateInput) {
    return this.prisma.ven_venda_perdida_retorno.update({
      where: { id },
      data: { ...data, updated_at: new Date() },
    });
  }

  /** Retornos gerados no período (quadro da aba Equipe da gestão do atacado). */
  async retornosGeradosEntre(de: Date, ate: Date) {
    return this.prisma.ven_venda_perdida_retorno.findMany({
      where: { gerada_em: { gte: de, lte: ate } },
    });
  }

  // ======================================= cobertura da fila por período
  /** Coberturas ativas, futuras e as que acabaram (vencidas ou encerradas) desde o corte. */
  async listarCoberturas(desde: Date) {
    return this.prisma.ven_fila_cobertura.findMany({
      where: { OR: [{ fim: { gte: desde } }, { encerrada_em: { gte: desde } }] },
      orderBy: { inicio: 'asc' },
    });
  }

  /** Coberturas valendo no dia (datas inclusive, não encerradas). */
  async coberturasAtivas(hoje: Date) {
    return this.prisma.ven_fila_cobertura.findMany({
      where: { encerrada_em: null, inicio: { lte: hoje }, fim: { gte: hoje } },
    });
  }

  /** Coberturas não encerradas em que `rep` é titular ou substituto e que cruzam o período. */
  async coberturasSobrepostas(rep: number, inicio: Date, fim: Date) {
    return this.prisma.ven_fila_cobertura.findMany({
      where: {
        encerrada_em: null,
        OR: [{ rep_titular_codigo: rep }, { rep_substituto_codigo: rep }],
        inicio: { lte: fim },
        fim: { gte: inicio },
      },
    });
  }

  async criarCobertura(data: {
    rep_titular_codigo: number;
    rep_titular_nome: string | null;
    rep_substituto_codigo: number;
    rep_substituto_nome: string | null;
    inicio: Date;
    fim: Date;
    criado_por: string | null;
  }) {
    return this.prisma.ven_fila_cobertura.create({ data });
  }

  async obterCobertura(id: string) {
    return this.prisma.ven_fila_cobertura.findUnique({ where: { id } });
  }

  async encerrarCobertura(id: string, por: string | null) {
    return this.prisma.ven_fila_cobertura.update({
      where: { id },
      data: { encerrada_em: new Date(), encerrada_por: por },
    });
  }

  /** Passa ao substituto as tarefas em andamento do titular que ainda não foram passadas. */
  async delegarTarefasDoTitular(
    titular: number,
    cob: { id: string; rep_titular_nome: string | null; rep_substituto_codigo: number; rep_substituto_nome: string | null },
  ) {
    return this.prisma.ven_fila_tarefa.updateMany({
      // delegada_por preenchido = a gestão devolveu a tarefa ao titular à mão: a cobertura não a puxa de volta
      where: { status: { in: ['ABERTA', 'ESCALADA'] }, rep_codigo: titular, rep_titular_codigo: null, delegada_por: null },
      data: {
        rep_codigo: cob.rep_substituto_codigo,
        rep_nome: cob.rep_substituto_nome,
        rep_titular_codigo: titular,
        rep_titular_nome: cob.rep_titular_nome,
        delegada_por: `cobertura:${cob.id}`,
        delegada_em: new Date(),
        cobertura_id: cob.id,
      },
    });
  }

  /**
   * Fim da cobertura: o que ela passou e ainda está em andamento volta ao
   * titular. Tarefa passada avulsa (sem cobertura_id) fica com quem está.
   * SQL direto porque updateMany não copia coluna para coluna.
   */
  async devolverTarefasDaCobertura(cobertura_id: string): Promise<number> {
    return this.prisma.$executeRaw`
      UPDATE ven_fila_tarefa
         SET rep_codigo = rep_titular_codigo, rep_nome = rep_titular_nome,
             rep_titular_codigo = NULL, rep_titular_nome = NULL,
             delegada_por = NULL, delegada_em = NULL, cobertura_id = NULL
       WHERE cobertura_id = ${cobertura_id} AND status IN ('ABERTA', 'ESCALADA')`;
  }

  /** Ids das coberturas vencidas (fim < hoje) ou encerradas que ainda seguram tarefa em andamento. */
  async coberturasVencidasComTarefas(hoje: Date): Promise<string[]> {
    const comTarefa = await this.prisma.ven_fila_tarefa.findMany({
      where: { status: { in: ['ABERTA', 'ESCALADA'] }, cobertura_id: { not: null } },
      select: { cobertura_id: true },
      distinct: ['cobertura_id'],
    });
    if (!comTarefa.length) return [];
    const vencidas = await this.prisma.ven_fila_cobertura.findMany({
      where: {
        id: { in: comTarefa.map((t) => t.cobertura_id!) },
        OR: [{ encerrada_em: { not: null } }, { fim: { lt: hoje } }],
      },
      select: { id: true },
    });
    return vencidas.map((c) => c.id);
  }

  // ===================================== esteira de resgate (fase 1, S3)
  /** Episódios em andamento (tudo que não é RECUPERADO/PERDIDO). */
  async resgatesAbertos() {
    return this.prisma.ven_resgate.findMany({
      where: { estagio: { notIn: ['RECUPERADO', 'PERDIDO'] } },
    });
  }

  /** Episódio em andamento de um cliente (no máximo um por construção). */
  async resgateAbertoDoCliente(cli_codigo: number) {
    return this.prisma.ven_resgate.findFirst({
      where: { cli_codigo, estagio: { notIn: ['RECUPERADO', 'PERDIDO'] } },
    });
  }

  /**
   * Usuário da intranet pelo id (cuid do /login/me) com o papel de vendas — quem
   * pode mexer na carteira. O código de login não vale: é conhecido de todos.
   */
  async usuarioVendas(ref: string | null | undefined) {
    const r = (ref ?? '').trim();
    if (!r) return null;
    return this.prisma.sis_usuarios.findFirst({
      where: { trash: 0, id: r },
      select: { id: true, codigo: true, nome: true, setor: true, vendas_hub_inicial: true, vendas_rep_codigo: true },
    });
  }

  async abrirResgates(
    rows: Array<{
      cli_codigo: number;
      cli_nome: string | null;
      rep_codigo: number | null;
      rep_nome: string | null;
      curva: string | null;
      faturamento_total: number;
      dias_sem_compra_abertura: number | null;
      sla_em: Date | null;
    }>,
  ) {
    if (!rows.length) return { count: 0 };
    return this.prisma.ven_resgate.createMany({ data: rows });
  }

  async atualizarResgate(
    id: string,
    data: {
      estagio?: string;
      contatado_em?: Date;
      proposta_em?: Date;
      fechado_em?: Date;
      sla_cumprido?: boolean | null;
      sla_em?: Date | null;
      rep_codigo?: number | null;
      rep_nome?: string | null;
    },
  ) {
    return this.prisma.ven_resgate.update({ where: { id }, data });
  }

  /** Fechados a partir de um corte — as colunas Recuperado/Perdido da esteira. */
  async resgatesFechadosDesde(desde: Date, rep_codigo?: number) {
    return this.prisma.ven_resgate.findMany({
      where: {
        estagio: { in: ['RECUPERADO', 'PERDIDO'] },
        fechado_em: { gte: desde },
        ...(rep_codigo != null ? { rep_codigo } : {}),
      },
      orderBy: { fechado_em: 'desc' },
    });
  }

  // ============================== painel esforço × resultado (fase 1, S3)
  /** Tarefas concluídas na janela, por vendedor e sinal que as fechou. */
  async tarefasConcluidasPorRepDesde(desde: Date) {
    return this.prisma.ven_fila_tarefa.groupBy({
      by: ['rep_codigo', 'conclusao_sinal'],
      where: { status: 'CONCLUIDA', concluida_em: { gte: desde } },
      _count: { _all: true },
    });
  }

  /** Escaladas em aberto agora, por vendedor — a pauta viva do supervisor. */
  async escaladasPorRep() {
    return this.prisma.ven_fila_tarefa.groupBy({
      by: ['rep_codigo'],
      where: { status: 'ESCALADA' },
      _count: { _all: true },
    });
  }

  /** Tarefas escaladas em aberto agora, uma linha por tarefa (clientes em risco na tela do gestor). */
  async tarefasEscaladas() {
    return this.prisma.ven_fila_tarefa.findMany({
      where: { status: 'ESCALADA' },
      select: { cli_codigo: true, cli_nome: true, rep_codigo: true, rep_nome: true, curva: true, motivo_geracao: true, escalada_em: true },
    });
  }

  /** SLA do resgate: episódios com prazo avaliado, abertos na janela. */
  async slaResgatePorRepDesde(desde: Date) {
    return this.prisma.ven_resgate.groupBy({
      by: ['rep_codigo', 'sla_cumprido'],
      where: { sla_em: { not: null }, sla_cumprido: { not: null }, aberto_em: { gte: desde } },
      _count: { _all: true },
    });
  }

  /** Desfechos por vendedor na janela (esforço da pesquisa de perda). */
  async desfechosPorRepDesde(desde: Date) {
    return this.prisma.ven_orcamento_desfecho.groupBy({
      by: ['rep_codigo'],
      where: { created_at: { gte: desde } },
      _count: { _all: true },
    });
  }

  // ================================ tela do supervisor do atacado (metas/KPIs)
  /**
   * Todas as linhas de meta do departamento (são poucas: ~13 indicadores × trocas).
   * Sem a tabela (DDL ainda não aplicado) devolve vazio e valem as metas padrão.
   */
  async metasAtacado() {
    try {
      const rows = await this.prisma.ven_atacado_meta.findMany({ orderBy: [{ vigente_desde: 'desc' }, { created_at: 'desc' }] });
      return rows.map((r) => ({
        ...r,
        valor: Number(r.valor),
        faixa_amarela: Number(r.faixa_amarela),
        vigente_desde: r.vigente_desde.toISOString().slice(0, 10),
      }));
    } catch {
      return [];
    }
  }

  /** Meta nova (append-only: mudar a meta é inserir outra linha). */
  async inserirMetaAtacado(data: {
    indicador: string;
    valor: number;
    faixa_amarela: number;
    vigente_desde: Date;
    observacao?: string | null;
    criado_por?: string | null;
    criado_por_nome?: string | null;
  }) {
    return this.prisma.ven_atacado_meta.create({ data });
  }

  // ================================ fechamento mensal da gestão do atacado
  /** Meses fechados (sem a foto), do mais recente ao mais antigo. */
  fechamentosAtacado() {
    return this.prisma.ven_atacado_fechamento.findMany({
      select: { ano: true, mes: true, nivel: true, pontos: true, venda: true, meta: true, fechado_em: true, fechado_por: true },
      orderBy: [{ ano: 'desc' }, { mes: 'desc' }],
    });
  }

  fechamentoAtacado(ano: number, mes: number) {
    return this.prisma.ven_atacado_fechamento.findUnique({ where: { ano_mes: { ano, mes } } });
  }

  /** Grava a foto do mês; reapurar regrava a mesma linha (única por ano/mês). */
  gravarFechamentoAtacado(d: {
    ano: number;
    mes: number;
    nivel: number;
    pontos: number;
    venda: number;
    meta: number;
    foto: Prisma.InputJsonValue;
    fechado_por: string;
  }) {
    const dados = { ...d, fechado_em: new Date() };
    return this.prisma.ven_atacado_fechamento.upsert({
      where: { ano_mes: { ano: d.ano, mes: d.mes } },
      create: dados,
      update: dados,
    });
  }

  /**
   * Tarefas da fila que "venceram ou fecharam" na janela — o universo do
   * "fila no prazo": prazo dentro da janela, ou concluída dentro dela.
   * Canceladas (troca de vendedor, cliente saiu) não contam.
   */
  async tarefasDaJanela(desde: Date, ate: Date) {
    return this.prisma.ven_fila_tarefa.findMany({
      where: {
        status: { not: 'CANCELADA' },
        OR: [{ prazo_em: { gte: desde, lte: ate } }, { concluida_em: { gte: desde, lte: ate } }],
      },
      select: { rep_codigo: true, status: true, prazo_em: true, concluida_em: true },
    });
  }

  /** Resgates com SLA (curva A) abertos na janela, com o resultado do prazo. */
  async resgatesComSlaNaJanela(desde: Date, ate: Date) {
    return this.prisma.ven_resgate.findMany({
      where: { sla_em: { not: null }, aberto_em: { gte: desde, lte: ate } },
      select: { rep_codigo: true, sla_cumprido: true, sla_em: true },
    });
  }

  /** Quando cada orçamento recebeu motivo (para o prazo de 3 dias úteis). */
  async desfechosDosOrcamentos(orcamentos: number[], empresa = 3): Promise<Map<number, Date>> {
    if (!orcamentos.length) return new Map();
    const rows = await this.prisma.ven_orcamento_desfecho.findMany({
      where: { empresa, orcamento: { in: orcamentos } },
      select: { orcamento: true, created_at: true },
    });
    return new Map(rows.map((r) => [r.orcamento, r.created_at]));
  }

  // ================================== sensor WhatsApp (terceiro sinal da fila)
  /**
   * Última mensagem ENVIADA por cliente — o sensor WAHA alimentando a fila:
   * mensagem depois da geração conclui a tarefa como os outros dois sinais
   * (orçamento/venda). Sem a tabela (DDL do piloto ainda não aplicado) ou sem
   * dados, devolve vazio e a fila segue só com os sinais do ERP.
   */
  /**
   * Orçamentos feitos NA INTRANET, por cliente: contam como esforço do vendedor
   * assim que SALVOS (decisão 03/09/2026) — último orçamento (fila/resgate) e
   * quantidade/valor nos 90 dias (quadrante). Cancelados ficam de fora.
   */
  async orcamentosIntranetPorCliente(): Promise<Map<number, { ult_orcamento: Date; orcamentos_90d: number; valor_orcado_90d: number }>> {
    try {
      const ha90 = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);
      const [ultimos, recentes] = await Promise.all([
        this.prisma.ven_orcamento.groupBy({
          by: ['cli_codigo'],
          where: { status: { not: 'CANCELADO' } },
          _max: { created_at: true },
        }),
        // Já enviado ao Celta (celta_orcamento) volta pela leitura do ERP como
        // orçamento de lá: contar aqui também dobraria o esforço do trimestre.
        this.prisma.ven_orcamento.groupBy({
          by: ['cli_codigo'],
          where: { status: { not: 'CANCELADO' }, celta_orcamento: null, created_at: { gte: ha90 } },
          _count: { _all: true },
          _sum: { total: true },
        }),
      ]);
      const mapa = new Map<number, { ult_orcamento: Date; orcamentos_90d: number; valor_orcado_90d: number }>();
      for (const u of ultimos) {
        if (u._max.created_at) mapa.set(u.cli_codigo, { ult_orcamento: u._max.created_at, orcamentos_90d: 0, valor_orcado_90d: 0 });
      }
      for (const r of recentes) {
        const l = mapa.get(r.cli_codigo);
        if (!l) continue;
        l.orcamentos_90d = r._count._all;
        l.valor_orcado_90d = Number(r._sum.total ?? 0);
      }
      return mapa;
    } catch {
      return new Map();
    }
  }

  async ultimaMensagemEnviadaPorCliente(): Promise<Map<number, Date>> {
    try {
      const grupos = await this.prisma.ven_wa_mensagem.groupBy({
        by: ['cli_codigo'],
        where: { direcao: 'ENVIADA', cli_codigo: { not: null } },
        _max: { timestamp: true },
      });
      return new Map(
        grupos
          .filter((g) => g.cli_codigo != null && g._max.timestamp != null)
          .map((g) => [g.cli_codigo as number, g._max.timestamp as Date]),
      );
    } catch {
      return new Map();
    }
  }

  /**
   * Mensagens de WhatsApp (as duas direções) desde um corte, por cliente — base do
   * nível da conversa depois do orçamento (`nivelWhatsapp`). `clis` recorta os
   * clientes; tabela fora do ar devolve mapa vazio.
   */
  async mensagensWhatsappDesde(
    desde: Date,
    clis?: number[],
  ): Promise<Map<number, Array<{ direcao: 'ENVIADA' | 'RECEBIDA'; timestamp: Date }>>> {
    try {
      const rows = await this.prisma.ven_wa_mensagem.findMany({
        where: { cli_codigo: clis ? { in: clis } : { not: null }, timestamp: { gte: desde } },
        select: { cli_codigo: true, direcao: true, timestamp: true },
      });
      const mapa = new Map<number, Array<{ direcao: 'ENVIADA' | 'RECEBIDA'; timestamp: Date }>>();
      for (const r of rows) {
        if (r.cli_codigo == null) continue;
        const l = mapa.get(r.cli_codigo) ?? mapa.set(r.cli_codigo, []).get(r.cli_codigo)!;
        l.push({ direcao: r.direcao as 'ENVIADA' | 'RECEBIDA', timestamp: r.timestamp });
      }
      return mapa;
    } catch {
      return new Map();
    }
  }

  /**
   * Mensagens ENVIADAS a estes clientes desde um corte, com o vendedor que
   * enviou. Serve para achar o contato do próprio dono da tarefa: a mensagem de
   * outro vendedor ao mesmo cliente não vale para ele.
   */
  async mensagensEnviadasAosClientes(
    clis: number[],
    desde: Date,
  ): Promise<Array<{ cli_codigo: number | null; rep_codigo: number | null; timestamp: Date }>> {
    try {
      return await this.prisma.ven_wa_mensagem.findMany({
        where: { direcao: 'ENVIADA', cli_codigo: { in: clis }, rep_codigo: { not: null }, timestamp: { gte: desde } },
        select: { cli_codigo: true, rep_codigo: true, timestamp: true },
      });
    } catch {
      return [];
    }
  }

  /**
   * Orçamentos da intranet por vendedor desde um corte — o esforço do painel
   * de resgate. Mesmo critério do resumo por cliente: salvo e não cancelado,
   * e só os que NÃO foram ao Celta (esses o ERP já conta).
   */
  async orcamentosIntranetPorRepDesde(desde: Date): Promise<Array<{ rep_codigo: number | null; qtd: number; valor: number }>> {
    try {
      const rows = await this.prisma.ven_orcamento.groupBy({
        by: ['rep_codigo'],
        where: { status: { not: 'CANCELADO' }, celta_orcamento: null, created_at: { gte: desde } },
        _count: { _all: true },
        _sum: { total: true },
      });
      return rows.map((r) => ({ rep_codigo: r.rep_codigo, qtd: r._count._all, valor: Number(r._sum.total ?? 0) }));
    } catch {
      return [];
    }
  }

  /**
   * Orçamentos da intranet criados em [desde, ate] que ainda não foram ao
   * Celta — entram na lista "sem desfecho" e na conversão ao lado dos do ERP.
   * Os enviados ao Celta já chegam pela leitura do ERP, com o número de lá.
   */
  async orcamentosIntranetEmitidos(desde: Date, ate: Date) {
    return this.prisma.ven_orcamento.findMany({
      where: { status: { notIn: ['CANCELADO', 'SUBSTITUIDO'] }, celta_orcamento: null, created_at: { gte: desde, lte: ate } },
      select: {
        id: true,
        numero: true,
        created_at: true,
        cli_codigo: true,
        cli_nome: true,
        rep_codigo: true,
        total: true,
        status: true,
        desfecho_em: true,
      },
    });
  }

  /**
   * Orçamentos da intranet criados (ou levados ao Celta) desde `desde`, em qualquer
   * status, com os produtos — o universo da rotina que reconhece orçamento substituído.
   */
  async orcamentosParaSubstituicao(desde: Date) {
    return this.prisma.ven_orcamento.findMany({
      where: { OR: [{ created_at: { gte: desde } }, { celta_importado_em: { gte: desde } }] },
      select: {
        id: true,
        numero: true,
        celta_orcamento: true,
        status: true,
        created_at: true,
        cli_codigo: true,
        desfecho_motivo: true,
        itens: { select: { pro_codigo: true } },
      },
    });
  }

  /** Data do primeiro orçamento da intranet (início do histórico da rotina de substituição). */
  async primeiroOrcamentoEm(): Promise<Date | null> {
    const r = await this.prisma.ven_orcamento.aggregate({ _min: { created_at: true } });
    return r._min.created_at;
  }

  /** Marcas de substituição gravadas (chave Celta +, intranet −). */
  async marcasSubstituicao(empresa = 3) {
    return this.prisma.ven_orcamento_substituido.findMany({
      where: { empresa },
      select: { orcamento: true, orcamento_id: true, substituto: true, substituto_id: true, origem: true, status_anterior: true },
    });
  }

  /** Ids dos orçamentos da intranet cancelados desde `desde` (cancelar grava updated_at). */
  async canceladosDesde(desde: Date): Promise<Set<string>> {
    const rows = await this.prisma.ven_orcamento.findMany({
      where: { status: 'CANCELADO', updated_at: { gte: desde } },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  /** Descarta o motivo da fila dos orçamentos que fecharam com nota própria. */
  async descartarMotivos(chaves: number[]) {
    if (!chaves.length) return { count: 0 };
    return this.prisma.ven_orcamento_desfecho.updateMany({
      where: { orcamento: { in: chaves }, descartado_em: null },
      data: { descartado_em: new Date() },
    });
  }

  // ============================================ perfil do cliente pelos orçamentos
  /** Itens dos orçamentos da intranet (por `ven_orcamento.id`), para o perfil do cliente. */
  async itensOrcamentosIntranet(ids: string[]): Promise<Map<string, Array<{ pro_codigo: number; quantidade: number; total: number }>>> {
    const out = new Map<string, Array<{ pro_codigo: number; quantidade: number; total: number }>>();
    if (!ids.length) return out;
    const rows = await this.prisma.ven_orcamento_item.findMany({
      where: { orcamento_id: { in: ids } },
      select: { orcamento_id: true, pro_codigo: true, quantidade: true, total: true },
    });
    for (const r of rows) {
      const lista = out.get(r.orcamento_id) ?? [];
      lista.push({ pro_codigo: r.pro_codigo, quantidade: Number(r.quantidade), total: Number(r.total) });
      out.set(r.orcamento_id, lista);
    }
    return out;
  }

  /**
   * Motivo apontado por chave do funil (Celta +, intranet −) dos orçamentos emitidos desde
   * `desde`: editor (`ven_orcamento.desfecho_motivo`, chave −numero) e fila
   * (`ven_orcamento_desfecho` sem `descartado_em`). O do editor vence, como no quadro de motivos.
   */
  async motivosPorChave(desde: Date): Promise<Map<number, string>> {
    const [editor, fila] = await Promise.all([
      this.prisma.ven_orcamento.findMany({
        where: { desfecho_motivo: { not: null }, created_at: { gte: desde } },
        select: { numero: true, desfecho_motivo: true },
      }),
      this.prisma.ven_orcamento_desfecho.findMany({
        where: { empresa: 3, descartado_em: null, emissao: { gte: desde } },
        select: { orcamento: true, motivo: true },
      }),
    ]);
    const out = new Map<number, string>(fila.map((f) => [f.orcamento, f.motivo]));
    for (const e of editor) out.set(-e.numero, e.desfecho_motivo!);
    return out;
  }

  /** Regrava o perfil inteiro: apaga as linhas da empresa 3 e insere o cálculo novo na mesma transação. */
  async gravarPerfis(linhas: Prisma.ven_cliente_perfil_orcamentoCreateManyInput[]) {
    return this.prisma.$transaction([
      this.prisma.ven_cliente_perfil_orcamento.deleteMany({ where: { empresa: 3 } }),
      this.prisma.ven_cliente_perfil_orcamento.createMany({ data: linhas }),
    ]);
  }

  /** Lista do perfil (sem `nao_ganhas` e `grupos`, que só o detalhe usa). */
  async perfis() {
    return this.prisma.ven_cliente_perfil_orcamento.findMany({
      where: { empresa: 3 },
      select: {
        cli_codigo: true, cli_nome: true, rep_codigo: true, rep_nome: true, janela_de: true, janela_ate: true,
        negociacoes: true, ganhas: true, valor_cotado: true, valor_fechado: true, rotulo: true,
        motivos: true, whatsapp: true, calculado_em: true,
      },
    });
  }

  /** Perfil completo de um cliente (null quando o cálculo não o incluiu). */
  async perfil(cli_codigo: number) {
    return this.prisma.ven_cliente_perfil_orcamento.findUnique({
      where: { empresa_cli_codigo: { empresa: 3, cli_codigo } },
    });
  }

  // ============================================ desfecho do orçamento (fase 1)
  /** Números de orçamento que JÁ têm motivo registrado (para filtrar a fila). */
  async orcamentosComDesfecho(empresa = 3): Promise<Set<number>> {
    const rows = await this.prisma.ven_orcamento_desfecho.findMany({
      where: { empresa },
      select: { orcamento: true },
    });
    return new Set(rows.map((r) => r.orcamento));
  }

  /** Chaves do funil (Celta +, intranet −) marcadas como substituídas: ficam fora dos indicadores. */
  async chavesSubstituidas(empresa = 3): Promise<Set<number>> {
    return new Set((await this.marcasSubstituicao(empresa)).map((r) => r.orcamento));
  }

  /** Marcar de novo corrige o motivo do mesmo orçamento — nunca duplica. */
  async upsertDesfecho(params: {
    empresa?: number;
    orcamento: number;
    emissao?: Date | null;
    cli_codigo: number;
    cli_nome?: string | null;
    rep_codigo?: number | null;
    rep_nome?: string | null;
    total?: number;
    motivo: string;
    observacao?: string | null;
    usuario_id?: string | null;
    usuario_nome?: string | null;
  }) {
    const { empresa = 3, orcamento, ...rest } = params;
    return this.prisma.ven_orcamento_desfecho.upsert({
      where: { empresa_orcamento: { empresa, orcamento } },
      create: { empresa, orcamento, ...rest },
      update: { ...rest, updated_at: new Date() },
    });
  }

  /** Contagem por motivo desde um corte — o placar da pesquisa de perda. */
  async resumoMotivosDesde(desde: Date, rep_codigo?: number) {
    const substituidos = await this.chavesSubstituidas();
    const rows = await this.prisma.ven_orcamento_desfecho.findMany({
      where: {
        created_at: { gte: desde },
        descartado_em: null,
        ...(rep_codigo != null ? { rep_codigo } : {}),
      },
      select: { orcamento: true, motivo: true, total: true },
    });
    const porMotivo = new Map<string, { motivo: string; quantidade: number; valor: number }>();
    for (const r of rows) {
      if (substituidos.has(r.orcamento)) continue;
      const m = porMotivo.get(r.motivo) ?? porMotivo.set(r.motivo, { motivo: r.motivo, quantidade: 0, valor: 0 }).get(r.motivo)!;
      m.quantidade++;
      m.valor += Number(r.total ?? 0);
    }
    return [...porMotivo.values()];
  }
}
