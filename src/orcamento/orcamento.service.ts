import { gerarPdfOrcamento, ModoDesconto, PdfItem, PdfOrcamento } from './orcamento.pdf';
import { mensagemWhatsapp } from './orcamento.mensagem';
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { comPromosDoPortal, fracaoCasada, fracaoPromoPortal, PromosPortal } from './promocao-portal';
import { OrcamentoErpRepository, ProdutoErp, ClienteErp, PromocaoItem, hojeYmd, OpcoesBusca, OrcamentoCelta, ordenarBuscaClientes } from './orcamento.erp.repository';
import { OrcamentoBiRepository, mesComissional, mesesAnteriores } from './orcamento.bi.repository';
import { periodoComissional } from '../carteirizacao/supervisao.indicadores';
import { ehGestaoVendas } from '../carteirizacao/papel';
import { cfgSemResposta, msgSemResposta, podeSemResposta } from '../carteirizacao/sem-resposta';
import { celulasDoOrcamento, comissaoComOrcamento } from './comissao';
import { erroUnificar, montarUnificado } from './unificar';
import { OrcamentoPrismaRepository, GiroItem, FiltroListaOrcamento, MarcaSubstituido } from './orcamento.prisma.repository';
import {
  Avaliacao,
  alcadaDoItem,
  avaliarItem,
  calcularBolsa,
  fechamentoDaBolsa,
  type BolsaEntrada,
  BOLSA_PISO_PADRAO,
  LINHA_4PCT_PADRAO,
  PISO_ITEM_PADRAO,
  PREMIO_PADRAO,
  parseDegrausBolsa,
  parseDegrausPremio,
  DEGRAUS_PREMIO_PADRAO,
  RESERVA_PCT_PADRAO,
  RESERVA_TETO_PADRAO,
  pisoPorDre,
  pisoPorVolume,
  degrauMix1,
  FAIXAS,
  FaixaVolume,
  absorcaoPromocao, colunaTabela, ehTabelaAtacado, precoDaTabela,
  RegraFaixa,
  round2,
  corteNaData,
  type TetoBolsa,
} from './regua';
import { AjusteBolsaDto, AlterarOportunidadeDto, DecisaoSaldoDto, DesfechoOrcamentoDto, ExcecaoReguaDto, ItemOrcamentoDto, RegistrarOportunidadeDto, SalvarOrcamentoDto, TributacaoDto, VendaPerdidaPesquisaDto } from './dto/orcamento.dto';
import { custoParaBolsa, PCT_VENDEDOR_PADRAO } from './oportunidade';
import { calcularDifal, calcularSt, descricaoIndicadorIe, regimeInterestadual, seloTributacao, type ParametrosSt, type RegimeInterestadual } from './tributacao';
import { aplicarDecisoes, pendenciasSaldo } from './saldo';
import { analisarItem, analisarPacote, foraDaRegua, type AnaliseItem, type AnalisePacote, type CandidatoEquivalente, type PrecoCanal90d } from './analise';
import { OrcamentoCeltaRepository, type ComparativoCelta } from './orcamento.celta.repository';
import { chaveIdempotencia, corpoParaCelta, diferencasComparativo, justificativaAlcada, soAscii, type LinhaComparativo } from './celta';
import { assinarComprovante, liberadorDoBloqueio } from './comprovante';
import { descBaseAcimaDoMaximo, descSobre } from './preco-base';
import { casarAjustes, validarAjuste, type AjusteParaCasar, type NfChave } from './ajuste-bolsa';
import { atribuirAjustes, bolsaDoOrcamento, bolsaNfPorOrcamento, casarOrcamentos, conciliar, descontoForaBolsaNoMes, excedenteDoOrcamento, valoresLinha, type OrcParaCasar } from './extrato-bolsa';

/**
 * As duas permissões (sis_permissoes.tela, com editar ou criar) que o Celta exige de quem libera
 * desconto acima do máximo: sem as duas o serviço recusa a aprovação e a tela não mostra o botão.
 */
export const PERMISSOES_APROVACAO = ['/vendas/orcamento/liberar-bloqueio', '/vendas/orcamento/desconto-excedido'] as const;
/** Permissão (sis_permissoes.tela, com editar ou criar) de quem ajusta a bolsa negativa de uma linha. */
export const PERMISSAO_AJUSTE_BOLSA = '/vendas/orcamento/ajustar-bolsa';
import { AvisosVendasService } from '../common/avisos/avisos-vendas.service';
import { OfertaRepository } from '../oferta/oferta.repository';
import { comOfertas, excedeLimite, foraDaBolsa, liberadoPeloPar, msgPar, msgTeto, niveisDaTabela, precoNoNivel, resolverCondicoes, restam, type TipoOferta } from '../oferta/oferta';
import { CacheVelho } from './cache-velho';
import { cronometro } from './leitura-lenta';
import { analyticsAtacadoGet } from '../common/analytics/analytics-atacado';

/* =============================================================================
   ORÇAMENTO DO ATACADO — regras.
   -----------------------------------------------------------------------------
   A tela existe para dar AUTONOMIA com trilho: o vendedor vê, por item, até
   onde pode ir sozinho (preço mínimo da régua) e, no mês, quanto de desconto
   ainda cabe sem perder o bônus da comissão. Abaixo do mínimo o orçamento não
   é proibido — vai para APROVAÇÃO do supervisor. Abaixo do custo é recusado.

   Fontes, por pergunta:
     saldo e preço de tabela do cliente  -> ERP ao vivo (erp-firebird-api)
     classe/faixa/desc. máx/preço mínimo -> régua v3 (Postgres) sobre o custo do ERP
     equivalentes                        -> grupos de similares da análise de estoque
     vendem juntos                       -> pares apurados no BI (cron semanal)
     bolsa de desconto do vendedor       -> BI, mês comissional (26 a 25): receita, custo e desconto
   ============================================================================= */

export interface ProdutoOrcamento {
  pro_codigo: number;
  descricao: string;
  referencia: string | null;
  ref_fabricante: string | null;
  ref_fornecedor: string | null;
  unidade: string | null;
  aplicacoes: string | null;
  ncm: string | null;
  localizacao: string | null;
  marca: string | null;
  grupo: string | null;
  subgrupo: string | null;
  subgrp_codigo: number | null;
  inativo: boolean;
  /** subtipo 09 (serviço): não tem preço de tabela nem saldo — entra com quantidade 1 e o preço informado no orçamento */
  servico: boolean;
  comercializavel: boolean;
  estoque_disponivel: number;
  estoque_reservado: number;
  estoque_fora: number;
  estoque_terceiros: number;
  custo: number | null;
  /** compra de oportunidade: custo que a BOLSA usa no lugar de `custo` (reserva da empresa); nulo = sem lote vigente */
  custo_bolsa: number | null;
  /** pesquisa: já há venda perdida registrada hoje deste item para o cliente (selo na grade) */
  venda_perdida_hoje?: boolean;
  preco_tabela: number;
  /** Preço da tabela do cliente ANTES da promoção (o "de:" da EST012). */
  preco_original: number;
  tabela_coluna: string;
  preco_fallback: boolean;
  preco_venda: number;
  preco_tabela_5: number;
  preco_tabela_2: number;
  /** Grupo de similares (pesquisa): mesma chave = mesma cadeia; `principal` = o cabeça. */
  grupo_chave: string | null;
  principal: boolean;
  avaliacao: Avaliacao;
  excecao_motivo: string | null;
  giro: Omit<GiroItem, 'pro_codigo'> | null;
  ultimo_preco_cliente: { dt_emissao: string; unitario: number; quantidade: number } | null;
  tem_equivalente: boolean;
  /** Promoção vigente na tabela do cliente: o preço é o promocional e não há desconto por cima. */
  /** tipo, oferta_item_id e restam (null = sem limite) só na oferta da intranet; ganho_unit e proxima_faixa só na tela do vendedor */
  promocao: {
    codigo: number; descricao: string; data_final: string; somente_avista: boolean; tipo?: TipoOferta; oferta_item_id?: number; restam?: number | null;
    /** máximo por cliente e o que resta dele para o cliente do orçamento (null = sem teto) */
    limite_cliente?: number | null; restam_cliente?: number | null;
    /** preço progressivo: primeiro nível (preco_tabela) a partir de qtd_minima; níveis adicionais na tabela do cliente */
    qtd_minima?: number; niveis?: { a_partir_de: number; preco: number }[];
    /** agarradinho: produto que precisa ir junto; libera `proporcao` unidades da oferta por unidade */
    par?: { pro_codigo: number; descricao: string | null; proporcao: number } | null;
    ganho_unit?: number; proxima_faixa?: { valor: number; a_partir_de: number } | null;
  } | null;
  /** Promoção do balcão (tabela 1) vigente, SEM preço na tabela do cliente — só informação. */
  promocao_balcao: { codigo: number; descricao: string; data_final: string; de: number; por: number } | null;
  /**
   * Como o item fica se o vendedor escolher vender FORA da promoção/liquidação:
   * tabela normal do cliente e avaliação da régua sobre ela (desconto e alçada
   * padrão, bolsa padrão). Nulo quando não há promoção vigente na tabela.
   */
  sem_promocao: { preco_tabela: number; tabela_coluna: string; preco_fallback: boolean; avaliacao: Avaliacao } | null;
  /** Só no conferir de orçamento em APROVACAO: análise do gerente (null = dentro da régua). */
  analise?: AnaliseItem | null;
}

export interface ClienteOrcamento {
  cli_codigo: number;
  cli_nome: string;
  cpf_cnpj: string | null;
  uf: string | null;
  cidade: string | null;
  fone: string | null;
  celular: string | null;
  contato: string | null;
  email: string | null;
  rep_codigo: number | null;
  tabela_preco: string | null;
  tabela_coluna: string;
  atacado: boolean;
  inativo: boolean;
  con_codigo: number | null;
  limite_credito: number;
  crediario_bloqueado: boolean;
  data_ult_compra: string | null;
  /** Defaults de pagamento do cadastro do cliente — o orçamento parte deles. */
  cp_codigo: number | null;
  fp_entrada: string | null;
  /** Venda líquida dos últimos 12 meses (BI) — só na busca; ausente se o BI não respondeu. */
  compras_12m?: number;
  /** Indicador da IE na NF-e (1 contribuinte, 2 isento, 9 não contribuinte) — decide ST × DIFAL fora do estado. */
  indicador_ie: number | null;
}

/** Como o imposto interestadual se aplica a este cliente/orçamento. */
export interface ResumoTributacao {
  regime: RegimeInterestadual;
  uf: string | null;
  indicador_ie: number | null;
  indicador_ie_descricao: string | null;
  presencial: boolean;
  /** Texto curto para o selo do cliente; nulo quando nada muda (mesmo estado). */
  selo: string | null;
}

/** Quantos candidatos a busca de cliente pede ao ERP antes de ordenar por canal/compras e cortar. */
const BUSCA_CLIENTES_CANDIDATOS = 60;
const BUSCA_CLIENTES_LIMITE = 20;

/**
 * Orçamentos FECHADOS que entram no casamento com as NFs: desfecho nos últimos 8 meses — os 6
 * meses do extrato mais a janela de 30 dias, com folga. Mais antigo sai sem `bolsa_nf`.
 */
const CASAMENTO_MESES = 8;

const CONCEITO: Record<number, string> = { 1: 'BOM', 2: 'REGULAR', 3: 'RUIM' };
// ADIADO é proposta viva (o cliente pediu para voltar num dia marcado): edita como ENVIADO.
const STATUS_EDITAVEL = new Set(['RASCUNHO', 'ENVIADO', 'APROVACAO', 'ADIADO']);

@Injectable()
export class OrcamentoService {
  private readonly logger = new Logger(OrcamentoService.name);

  constructor(
    private readonly erp: OrcamentoErpRepository,
    private readonly bi: OrcamentoBiRepository,
    private readonly db: OrcamentoPrismaRepository,
    private readonly celta: OrcamentoCeltaRepository,
    private readonly avisos: AvisosVendasService,
    private readonly ofertas: OfertaRepository,
  ) {}

  /* ---------------------------------------------------------- parâmetros */

  private avisouTeto = false;

  /** Sai inteiro na resposta de GET /orcamento/regua (tela): nada secreto aqui — chaves e senhas se leem do ambiente onde são usadas. */
  parametros() {
    const num = (k: string, d: number) => {
      const v = Number(process.env[k]);
      return Number.isFinite(v) && v > 0 ? v : d;
    };
    // como `num`, mas aceita 0 (desliga); vazio ou inválido fica no padrão
    const numOuZero = (k: string, d: number) => {
      const t = (process.env[k] ?? '').trim();
      const v = Number(t);
      return t !== '' && Number.isFinite(v) && v >= 0 ? v : d;
    };
    // Teto da bolsa por linha: só vale para venda emitida a partir de ORCAMENTO_TETO_DESDE. Corte
    // ligado sem data válida fica DESLIGADO — aplicar o teto sem vigência mudaria a bolsa de venda já feita.
    const tetoCorte = num('ORCAMENTO_TETO_CORTE', 0);
    const tetoDesde = diaValido(process.env.ORCAMENTO_TETO_DESDE);
    if (tetoCorte > 0 && !tetoDesde && !this.avisouTeto) {
      this.avisouTeto = true;
      this.logger.warn(`ORCAMENTO_TETO_CORTE=${tetoCorte} sem ORCAMENTO_TETO_DESDE válida (AAAA-MM-DD): teto da bolsa por linha DESLIGADO.`);
    }
    return {
      // Bolsa. Modo 'dre' (padrão): o piso sai da DRE do canal (janela de meses fechados) — custo,
      // despesas fixas e variáveis REAIS, meta de 4% — e a linha dos 4% é o próprio piso. Modo
      // 'degrau': tabela volume→piso pela média dos 3 últimos meses. Modo 'fixo': piso e linha por
      // env (bolsa "adiantada"). Prêmio = fração do lucro acima da linha; piso absoluto do item.
      bolsa_modo: (['fixo', 'degrau', 'dre'].find((m) => m === (process.env.ORCAMENTO_BOLSA_MODO ?? 'dre').toLowerCase()) ?? 'dre') as 'fixo' | 'degrau' | 'dre',
      bolsa_dre_meses: Math.max(1, Math.round(num('ORCAMENTO_BOLSA_DRE_MESES', 12))),
      meta_resultado: num('ORCAMENTO_META_RESULTADO', 0.04),
      bolsa_degraus: parseDegrausBolsa(process.env.ORCAMENTO_BOLSA_DEGRAUS),
      bolsa_piso: num('ORCAMENTO_BOLSA_PISO', BOLSA_PISO_PADRAO),
      // teto da bolsa por linha (tetoLinha): tabela ≤ corte → pct × líquido; acima → custo da linha. Corte 0 = desligado.
      teto_corte: tetoDesde ? tetoCorte : 0,
      teto_pct: num('ORCAMENTO_TETO_PCT', 0.4),
      teto_desde: tetoDesde,
      // 0 (padrão) = a linha do prêmio é o próprio piso: prêmio sobre TODO o saldo retido.
      linha_4pct: num('ORCAMENTO_LINHA_4PCT', 0),
      // taxa fixa do prêmio: só vale com ORCAMENTO_PREMIO_DEGRAUS vazio (ou sem degrau válido)
      premio_pct: num('ORCAMENTO_PREMIO_PCT', PREMIO_PADRAO),
      // escada do prêmio por atingimento da meta do mês ("mínimo:taxa", mínimo em fração da meta)
      premio_degraus: parseDegrausPremio(process.env.ORCAMENTO_PREMIO_DEGRAUS ?? DEGRAUS_PREMIO_PADRAO),
      // reserva do saldo retido para o mês seguinte, fora do prêmio: fração e teto em R$ (0 = sem reserva)
      reserva_pct: Math.min(1, numOuZero('ORCAMENTO_RESERVA_PCT', RESERVA_PCT_PADRAO)),
      reserva_teto: numOuZero('ORCAMENTO_RESERVA_TETO', RESERVA_TETO_PADRAO),
      piso_item: num('ORCAMENTO_ITEM_PISO', PISO_ITEM_PADRAO),
      validade_dias: num('ORCAMENTO_VALIDADE_DIAS', 7),
      // ICMS fora do estado: UFs liberadas (a situação 010 é do Pará; outro estado entra quando o
      // fiscal cadastrar a situação dele) e a situação tributária do ST no Celta.
      tributacao_ufs: (process.env.ORCAMENTO_TRIBUTACAO_UFS ?? 'PA').split(',').map((u) => u.trim().toUpperCase()).filter(Boolean),
      st_situacao: (process.env.ORCAMENTO_ST_SITUACAO ?? '010').trim(),
      // Mandar regime e DIFAL/ST por item na importação ao Celta: só quando a api-vendas-service
      // que os aceita (plano v3, seção 11) estiver no ar — a atual recusa campo desconhecido.
      // painel sem dotenv entrega o valor cru: aceita aspas em volta e comentário depois
      celta_tributacao: ['1', 'true', 'sim'].includes((process.env.ORCAMENTO_CELTA_TRIBUTACAO ?? '').replace(/#.*$/, '').replace(/["']/g, '').trim().toLowerCase()),
      /** USUARIOS.USU_CODIGO do Celta (INTRANET-ORÇ) que libera o bloqueio de orçamento dentro da alçada do vendedor */
      celta_usuario_alcada: num('ORCAMENTO_CELTA_USUARIO_ALCADA', 258),
      // leitura da tela (lista, card, extrato, casamento) acima disto em ms sai no log com o tempo de cada etapa; 0 desliga
      log_lento_ms: numOuZero('ORCAMENTO_LOG_LENTO_MS', 2000),
    };
  }

  async regua() {
    return { regua: await this.db.regua(), volume: await this.db.volume(), faixas: FAIXAS, parametros: this.parametros() };
  }

  async salvarExcecao(proCodigo: number, dto: ExcecaoReguaDto) {
    return this.db.salvarExcecao(proCodigo, dto);
  }

  listarExcecoes() {
    return this.db.listarExcecoes();
  }

  /* ------------------------------------------------------------- cliente */

  private mapCliente(c: ClienteErp): ClienteOrcamento {
    const tabela = c.TABELA_PRECO;
    return {
      cli_codigo: c.CLI_CODIGO,
      cli_nome: c.CLI_NOME,
      cpf_cnpj: c.CPF_CNPJ,
      uf: c.UF,
      cidade: c.CIDADE,
      fone: c.FONE,
      celular: c.CELULAR,
      contato: c.CONTATO,
      // CLIENTES não tem coluna de e-mail no Celta (só FONE/CELULAR/CONTATO).
      email: null,
      rep_codigo: c.REP_CODIGO,
      tabela_preco: tabela,
      tabela_coluna: precoDaTabela({}, tabela).coluna,
      atacado: ehTabelaAtacado(tabela),
      inativo: c.INATIVO === 'S',
      con_codigo: c.CON_CODIGO,
      limite_credito: Number(c.LIMITE_CREDITO ?? 0),
      crediario_bloqueado: c.BLOQUEAR_VENDA_CREDIARIO === 'S',
      data_ult_compra: c.DATA_ULT_COMPRA,
      cp_codigo: c.CP_CODIGO == null ? null : Number(c.CP_CODIGO),
      fp_entrada: c.FP_ENTRADA ? String(c.FP_ENTRADA).trim() || null : null,
      indicador_ie: c.INDICADOR_IE_DESTINATARIO,
    };
  }

  /** Regime do imposto interestadual do cliente para a presença informada (padrão: não presencial). */
  resumoTributacao(c: { UF: string | null; INDICADOR_IE_DESTINATARIO: number | null }, presencial = false): ResumoTributacao {
    const regime = regimeInterestadual({ uf: c.UF, indicador_ie: c.INDICADOR_IE_DESTINATARIO }, presencial, this.parametros().tributacao_ufs);
    return {
      regime,
      uf: c.UF ? String(c.UF).trim().toUpperCase() : null,
      indicador_ie: c.INDICADOR_IE_DESTINATARIO,
      indicador_ie_descricao: descricaoIndicadorIe(c.INDICADOR_IE_DESTINATARIO),
      presencial,
      selo: seloTributacao(regime, c.UF),
    };
  }

  /**
   * Busca de cliente ordenada: canal (2/5) → compras 12 m → nome. O ERP devolve
   * até 60 candidatos; só esses vão ao BI (uma consulta), e a lista é cortada em
   * 20. BI fora do ar não derruba a busca — fica sem o critério de compras.
   */
  async buscarClientes(q: string, todos = false) {
    const r = await this.erp.buscarClientes(q, todos, BUSCA_CLIENTES_CANDIDATOS);
    let compras = new Map<number, number>();
    try {
      compras = await this.bi.comprasClientes12m(r.clientes.map((c) => c.CLI_CODIGO));
    } catch (e) {
      this.logger.warn(`BI indisponível para as compras 12m da busca de cliente: ${(e as Error).message}`);
    }
    const o = ordenarBuscaClientes(r.clientes, compras, BUSCA_CLIENTES_LIMITE, r.truncado);
    return {
      clientes: o.clientes.map((c) => ({ ...this.mapCliente(c), compras_12m: compras.get(c.CLI_CODIGO) ?? 0 })),
      truncado: o.truncado,
      limite: BUSCA_CLIENTES_LIMITE,
    };
  }

  /** Cabeçalho do cliente: cadastro ao vivo + crédito em aberto e histórico do BI. */
  /* ----------------------------------------------------------- pagamento */

  /** Vendedores do filtro da lista e do seletor do editor: ativos do atacado na comissão. */
  vendedores() {
    return this.bi.vendedoresAtacado();
  }

  /** Listas do Celta para os seletores do orçamento (condições de venda e formas ativas). */
  async pagamento() {
    const [condicoes, formas] = await Promise.all([this.erp.condicoesPagto(), this.erp.formasPagto()]);
    return { condicoes, formas };
  }

  /** Condição e forma do DTO conferidas no Celta, com a descrição copiada para o PDF e a mensagem. */
  private async pagamentoDe(dto: SalvarOrcamentoDto) {
    const cp = dto.cp_codigo ?? null;
    const fp = dto.fp_codigo?.trim() || null;
    let cp_descricao: string | null = null;
    let fp_descricao: string | null = null;
    if (cp != null) {
      const c = (await this.erp.condicoesPagto()).find((x) => x.cp_codigo === cp);
      if (!c) throw new BadRequestException(`Condição de pagamento ${cp} não existe, está inativa ou não é de venda.`);
      cp_descricao = c.descricao;
    }
    if (fp) {
      const f = (await this.erp.formasPagto()).find((x) => x.fp_codigo === fp);
      if (!f) throw new BadRequestException(`Forma de pagamento ${fp} não existe ou está inativa.`);
      fp_descricao = f.descricao;
    }
    return { cp_codigo: cp, cp_descricao, fp_codigo: fp, fp_descricao };
  }

  async cliente(cli: number) {
    const c = await this.erp.clientePorCodigo(cli);
    if (!c) throw new NotFoundException(`Cliente ${cli} não encontrado no ERP.`);
    const base = this.mapCliente(c);
    let resumo: Awaited<ReturnType<OrcamentoBiRepository['resumoCliente']>> | null = null;
    try {
      resumo = await this.bi.resumoCliente(cli);
    } catch (e) {
      this.logger.warn(`BI indisponível para o resumo do cliente ${cli}: ${(e as Error).message}`);
    }
    const liberado = !base.crediario_bloqueado && (resumo?.crediario ?? 'LIBERADO').toUpperCase() !== 'BLOQUEADO';
    const emAberto = resumo?.valor_em_aberto ?? 0;
    const dataUlt = [base.data_ult_compra, resumo?.ult_compra].filter(Boolean).sort().pop() ?? null;
    const dias = dataUlt ? Math.floor((Date.now() - new Date(dataUlt).getTime()) / 86_400_000) : null;
    return {
      ...base,
      // vendedor da carteira: a tela avisa quando o orçamento é de outro vendedor
      rep_nome: await this.erp.nomeRepresentante(base.rep_codigo),
      conceito: base.con_codigo != null ? CONCEITO[base.con_codigo] ?? `Conceito ${base.con_codigo}` : null,
      crediario_liberado: liberado,
      valor_em_aberto: emAberto,
      titulos_vencidos: resumo?.titulos_vencidos ?? 0,
      limite_disponivel: liberado ? round2(base.limite_credito - emAberto) : 0,
      faturamento_12m: resumo?.faturamento_12m ?? 0,
      pedidos_12m: resumo?.pedidos_12m ?? 0,
      data_ult_compra: dataUlt,
      dias_sem_compra: dias,
      desconto_padrao_erp: resumo?.desconto_padrao ?? null,
      bi_disponivel: resumo != null,
      // imposto fora do estado, na presença padrão (não presencial); a tela reavalia ao marcar presencial
      tributacao: this.resumoTributacao(c),
    };
  }

  /**
   * Chegadas previstas (pedido de compra / carga em trânsito) dos códigos pedidos — até 200 por
   * chamada. Olha o próprio produto E o grupo de similares dele (a mesma regra dos equivalentes):
   * a chegada de um similar vem marcada `similar: true`, com o código e a descrição de quem chega,
   * porque o vendedor precisa dizer ao cliente que é outro item. `pro_codigo` é sempre o código
   * PEDIDO (o que está sem saldo); quem chega está em `chegada_codigo`.
   * Junto vêm os SIMILARES COM SALDO agora (`com_saldo`, saldo lido do ERP sem cache, ativos e
   * comercializáveis, maior saldo primeiro): é a resposta mais útil para um item sem saldo.
   * E o que está AGUARDANDO LIBERAÇÃO (`aguardando`): a nota de compra já foi lançada na empresa
   * fiscal (o pedido vira "Entregue" e some das chegadas), mas ainda não entrou na empresa 3 —
   * a peça está na loja, na conferência do recebimento, e ainda não tem saldo para vender.
   */
  /**
   * AGUARDANDO LIBERAÇÃO por código: itens de nota de compra lançada na empresa fiscal cuja
   * NF ainda não entrou na gerencial (peça na loja, em conferência, sem saldo para vender).
   */
  private async aguardandoLiberacao(codigos: number[]) {
    const lancadas = await this.db.itensDeNfLancada(codigos);
    const naGerencial = lancadas.length ? await this.erp.nfsLancadasNaGerencial(lancadas.map((l) => l.chave_nfe)) : new Set<string>();
    const m = new Map<number, typeof lancadas>();
    for (const l of lancadas.filter((x) => !naGerencial.has(x.chave_nfe))) m.set(l.pro_codigo, [...(m.get(l.pro_codigo) ?? []), l]);
    return m;
  }

  /**
   * Saldo que vale para decidir o orçamento: disponível no ERP + aguardando liberação. Peça em
   * conferência não é pendência de saldo (o vendedor segue, e o papel avisa "aguardando liberação").
   */
  private async saldoComLiberacao(codigos: number[], produtos: ProdutoOrcamento[]) {
    const aguardando = await this.aguardandoLiberacao(codigos).catch(() => new Map<number, Array<{ quantidade: number }>>());
    const soma = (cod: number) => (aguardando.get(cod) ?? []).reduce((s, a) => s + Number(a.quantidade), 0);
    return {
      aguardando: soma,
      // serviço não controla estoque: saldo infinito, nunca é pendência
      saldoPor: new Map<number, number | undefined>(produtos.map((p) => [p.pro_codigo, p.servico ? Number.POSITIVE_INFINITY : Math.max(0, p.estoque_disponivel) + soma(p.pro_codigo)])),
    };
  }

  async chegadas(codigos: number[]) {
    const limpos = [...new Set(codigos.filter((c) => Number.isInteger(c) && c > 0))].slice(0, 200);
    if (!limpos.length) return { aguardando: [], chegadas: [], com_saldo: [] };
    const membros = await this.db.gruposDe(limpos); // todos os membros dos grupos dos códigos pedidos
    const chaveDe = new Map(membros.map((m) => [m.pro_codigo, m.chave]));
    const doGrupo = new Map<string, number[]>();
    for (const m of membros) doGrupo.set(m.chave, [...(doGrupo.get(m.chave) ?? []), m.pro_codigo]);
    const previstas = await this.db.chegadasPrevistas([...new Set([...limpos, ...membros.map((m) => m.pro_codigo)])]);
    const porCodigo = new Map<number, typeof previstas>();
    for (const p of previstas) porCodigo.set(p.pro_codigo, [...(porCodigo.get(p.pro_codigo) ?? []), p]);
    const similaresDe = (cod: number) => {
      const chave = chaveDe.get(cod);
      return (chave ? doGrupo.get(chave) ?? [] : []).filter((c) => c !== cod);
    };
    const aguardandoPorCodigo = await this.aguardandoLiberacao([...new Set([...limpos, ...membros.map((m) => m.pro_codigo)])]);
    const erpSimilares = await this.erp.produtosPorCodigo([...new Set(limpos.flatMap(similaresDe))]);
    const comSaldo = new Map(
      erpSimilares.filter((p) => p.ESTOQUE_DISPONIVEL > 0 && p.INATIVO !== 'S' && p.COMERCIALIZAVEL !== 'N').map((p) => [p.PRO_CODIGO, p]),
    );
    return {
      aguardando: limpos.flatMap((cod) =>
        [cod, ...similaresDe(cod)].flatMap((c) =>
          (aguardandoPorCodigo.get(c) ?? []).map((l) => ({ pro_codigo: cod, item_codigo: c, similar: c !== cod, pedido: l.pedido, quantidade: l.quantidade, dt_entrada: l.dt_entrada })),
        ),
      ),
      chegadas: limpos.flatMap((cod) => {
        const linhas = [cod, ...similaresDe(cod)].flatMap((c) =>
          (porCodigo.get(c) ?? []).map(({ pro_codigo, ...resto }) => ({ pro_codigo: cod, chegada_codigo: pro_codigo, similar: pro_codigo !== cod, ...resto })),
        );
        // o próprio item antes dos similares; dentro de cada bloco, a data mais próxima primeiro
        return linhas.sort((a, b) => Number(a.similar) - Number(b.similar) || a.data.localeCompare(b.data));
      }),
      com_saldo: limpos.flatMap((cod) =>
        similaresDe(cod)
          .flatMap((c) => (comSaldo.has(c) ? [comSaldo.get(c)!] : []))
          .sort((a, b) => b.ESTOQUE_DISPONIVEL - a.ESTOQUE_DISPONIVEL)
          .map((p) => ({ pro_codigo: cod, similar_codigo: p.PRO_CODIGO, descricao: p.PRO_DESCRICAO, estoque_disponivel: p.ESTOQUE_DISPONIVEL })),
      ),
    };
  }

  /* --------------------------------------------------------------- bolsa */

  /**
   * Teto da bolsa por linha em vigor. `teto` vai às leituras por linha de NF, que filtram pela
   * emissão (≥ desde). `ativo` = hoje (Cuiabá) já está na vigência: só então o teto vale para o que
   * não tem NF — orçamento em edição, enviados em aberto e bolsa gravada no fechamento.
   */
  private tetoVigente() {
    const p = this.parametros();
    const teto: TetoBolsa = { corte: p.teto_corte, pct: p.teto_pct, desde: p.teto_desde };
    return { teto, ativo: corteNaData(teto, diaCuiaba(new Date())) > 0 };
  }

  /**
   * A bolsa de desconto do vendedor no mês comissional: o que a venda gerou
   * acima do piso (receita − custo × piso), o que já foi gasto em desconto, o
   * que ainda cabe — e, com o orçamento em edição, como fica depois. Também o
   * lucro acima da linha dos 4% (base do prêmio) e o rateio por cliente.
   */
  async bolsa(
    rep: number,
    orc?: {
      receita: number; desconto: number; custo: number; sem_custo: number; m1a?: number; m1b?: number; m1c?: number; m1d?: number; m23?: number;
      /** promoção: o que a empresa absorve neste orçamento — já somado pela tela, ou as linhas para somar aqui com o piso */
      absorvido?: number; promos?: Array<{ preco: number; custo: number | null; qtd: number }>;
      /** ajuste da bolsa negativa: R$ que a empresa assume neste orçamento (≥ 0) */
      ajuste?: number;
      /** teto da bolsa por linha: o excedente deste orçamento já somado pela tela, ou os itens para somar aqui com o piso */
      excedente_orc?: number;
      itens_teto?: Array<{ quantidade: number; total: number; custo_ref: number | null; preco_tabela: number }>;
    },
  ) {
    const { teto, ativo } = this.tetoVigente();
    const periodo = mesComissional();
    const t = cronometro(this.parametros().log_lento_ms);
    // o piso entra na leitura do mês (metade da promoção) — por isso vem antes; serviços ficam fora da bolsa
    const [{ piso, linha, pisoDre, degrau, vol }, servicos] = await t.etapa('piso', Promise.all([this.pisoVigente(periodo), this.servicosDoErp()]));
    // compra de oportunidade: lotes que cobrem vendas do mês (vigentes ou encerrados há pouco)
    const lotes = await t.etapa('lotes', this.oportunidadesParaBolsa(2));
    const [{ v, ajustes, entrada, foraPorCliente }, clientes, celulas, cfgComissao, canalSaldo] = await Promise.all([
      t.etapa('mes', this.entradaDoMes(rep, periodo, { piso, linha, servicos, lotes, mesesAjuste: 2, teto })),
      // rateio por cliente e células da comissão: 1 minuto por vendedor, como o mês — o editor chama a
      // bolsa a cada alteração de item e só a parte do orçamento em edição muda; a falha fica fora do cache
      t.etapa('clientes', this.clientesCache.ler(`${rep}|${periodo.ano}-${periodo.mes}|${piso}|${teto.corte}-${teto.pct}-${teto.desde}`, () => this.bi.bolsaPorCliente(rep, periodo.ano, periodo.mes, lotes, piso, teto)).catch((e) => {
        this.logger.warn(`Bolsa por cliente indisponível (rep ${rep}): ${(e as Error).message}`);
        return [];
      })),
      t.etapa('comissao', this.celulasCache.ler(`${rep}|${periodo.ano}-${periodo.mes}`, () => this.bi.celulasComissao(rep, periodo.ano, periodo.mes)).catch((e) => {
        this.logger.warn(`Células da comissão indisponíveis (rep ${rep}): ${(e as Error).message}`);
        return null;
      })),
      t.etapa('comissao_param', this.bi.parametrosComissao().catch((e) => {
        this.logger.warn(`Parâmetros da comissão indisponíveis: ${(e as Error).message}`);
        return null;
      })),
      t.etapa('canal', this.saldoCanal(periodo, piso, linha, servicos, lotes, teto)),
    ]);
    const ajustePorCliente = new Map<number, number>();
    for (const l of ajustes) ajustePorCliente.set(l.cli_codigo, (ajustePorCliente.get(l.cli_codigo) ?? 0) + l.efetivo);
    // Bolsa do CANAL atacado no mês. Com este orçamento conta só o desconto em R$ que ele dá:
    // preço de tabela abaixo do piso é preço da empresa, não entra na regra.
    const canal = canalSaldo == null ? null : { saldo: canalSaldo, saldo_apos: round2(canalSaldo - Math.max(0, orc?.desconto ?? 0)) };
    // promoção: metade do que o item tira da bolsa é da empresa — no mês vem do BI (flag PROMOCAO da venda); aqui, o orçamento em edição
    const absorvidoOrc = orc?.absorvido ?? (orc?.promos ? orc.promos.reduce((s, x) => s + absorcaoPromocao(x.preco, x.custo, piso, x.qtd), 0) : 0);
    // teto por linha do orçamento em edição (sempre venda nova): só com a regra já em vigor hoje
    const excedenteOrc = !ativo ? 0 : (orc?.excedente_orc ?? (orc?.itens_teto ? excedenteDoOrcamento(orc.itens_teto, piso, teto.corte, teto.pct) : 0));
    // Comissão do mês como está e como fica com o orçamento (mesma regra do fechamento;
    // sem abatimentos manuais e média de férias — é estimativa para decidir na hora).
    const comissao = celulas && cfgComissao ? comissaoComOrcamento(celulas, celulasDoOrcamento(orc ?? {}), cfgComissao) : null;
    const bolsa = calcularBolsa({
      ...entrada,
      receita_orc: orc?.receita ?? 0,
      desconto_orc: orc?.desconto ?? 0,
      custo_orc: orc?.custo ?? 0,
      sem_custo_orc: orc?.sem_custo ?? 0,
      absorvido_orc: absorvidoOrc,
      ajuste_orc: orc?.ajuste ?? 0,
      excedente_orc: excedenteOrc,
      // regra fora de vigência hoje sai zerada: a tela entende 0 como desligada e não aplica nada
      teto_corte: ativo ? teto.corte : 0,
      teto_pct: ativo ? teto.pct : 0,
      teto_desde: teto.desde,
    });
    const part = v.venda_liquida > 0 ? v.mix1_liquido / v.venda_liquida : 0;
    const abertos = await t.etapa('abertos', this.db.abertosDoVendedor(rep));
    t.fim(`bolsa rep ${rep}`, (m) => this.logger.warn(m));
    // Se todos os enviados fecharem, é isto que entra na bolsa (item sem custo é neutro; teto por linha em vigor).
    let saldoAbertos = 0;
    for (const o of abertos) {
      // liquidação/campanha da intranet fica fora da bolsa, como no fechamento
      const itens = (o.itens ?? []).filter((i) => i.fora_promocao || !foraDaBolsa(i.oferta_tipo)).map((i) => ({
        quantidade: Number(i.quantidade), total: Number(i.total), custo_ref: i.custo_ref != null ? Number(i.custo_ref) : null, preco_tabela: Number(i.preco_tabela),
      }));
      for (const i of itens) saldoAbertos += i.custo_ref != null && i.custo_ref > 0 ? i.total - i.custo_ref * i.quantidade * piso : 0;
      if (ativo) saldoAbertos -= excedenteDoOrcamento(itens, piso, teto.corte, teto.pct);
    }
    const porCliente = clientes
      .map((c) => {
        // liquidação/campanha da intranet: a mesma parte que sai do mês sai do cliente
        const f = foraPorCliente.get(c.cli_codigo) ?? { venda_liquida: 0, custo: 0, excedente: 0 };
        const venda = c.venda_liquida - f.venda_liquida;
        return {
          cli_codigo: c.cli_codigo,
          cli_nome: c.cli_nome,
          venda_liquida: round2(venda),
          desconto: round2(c.desconto),
          saldo: round2(venda - (c.custo - f.custo) * piso + (ajustePorCliente.get(c.cli_codigo) ?? 0) - (c.excedente - f.excedente)),
        };
      })
      .sort((a, b) => b.saldo - a.saldo);
    return {
      periodo,
      notas: v.notas,
      venda_liquida: round2(v.venda_liquida),
      bolsa,
      mix1: { ...degrauMix1(part), venda_mix1: round2(v.mix1_liquido) },
      em_aberto: {
        quantidade: abertos.length,
        total: round2(abertos.reduce((s, o) => s + Number(o.total), 0)),
        desconto: round2(abertos.reduce((s, o) => s + Number(o.desconto_total), 0)),
        saldo_se_fechar_tudo: round2(bolsa.saldo + saldoAbertos),
      },
      por_cliente: porCliente,
      canal,
      comissao,
      // De onde veio o piso: o degrau do canal (e quanto falta para o próximo) ou o valor fixo.
      volume: pisoDre
        ? { modo: 'dre' as const, ...pisoDre }
        : degrau && vol
        ? {
            modo: 'degrau' as const,
            media_3m: round2(vol.media_mes),
            meses: vol.meses.map((m) => ({ ...m, receita: round2(m.receita) })),
            piso: degrau.piso,
            degrau_min: degrau.degrau_min,
            proximo_min: degrau.proximo_min,
            proximo_piso: degrau.proximo_piso,
            falta: degrau.falta,
          }
        : { modo: 'fixo' as const, piso, linha },
    };
  }

  /**
   * Entrada de calcularBolsa para o mês comissional `periodo` do vendedor, sem orçamento em edição:
   * o mês pela leitura do card (mesDaBolsa), a meta do mês, o saldo inicial (ven_bolsa_mes) e os
   * parâmetros do prêmio. O card e o fechamento do mês partem daqui.
   */
  private async entradaDoMes(
    rep: number,
    periodo: { ano: number; mes: number },
    c: { piso: number; linha: number; servicos: number[]; lotes: Parameters<OrcamentoBiRepository['bolsaVendedor']>[5]; mesesAjuste: number; teto: TetoBolsa; direto?: boolean },
  ) {
    const p = this.parametros();
    const [[v, ajustes, , foraPorCliente], meta, inicial] = await Promise.all([
      this.mesDaBolsa(rep, periodo, c.piso, c.servicos, c.lotes, c.mesesAjuste, c.teto, c.direto),
      // sem meta (ou leitura falhou) o prêmio cai no degrau mais baixo
      this.db.metaVendedor(rep, periodo.ano, periodo.mes).catch((e) => {
        this.logger.warn(`Meta do vendedor indisponível (rep ${rep}): ${(e as Error).message}`);
        return null;
      }),
      // sem linha (mês sem fechamento anterior) o saldo inicial é 0
      this.db.bolsaMes(rep, periodo.ano, periodo.mes).then(
        (r) => (r ? Number(r.saldo_inicial) : 0),
        (e) => {
          this.logger.warn(`Saldo inicial da bolsa indisponível (rep ${rep}): ${(e as Error).message}`);
          return 0;
        },
      ),
    ]);
    const entrada: BolsaEntrada = {
      receita_mtd: v.venda_liquida,
      custo_mtd: v.custo,
      desconto_mtd: v.desconto,
      absorvido_mtd: v.absorvido,
      ajuste_mtd: ajustes.reduce((s, l) => s + l.efetivo, 0),
      excedente_mtd: v.excedente,
      piso: c.piso,
      linha: c.linha,
      premio_pct: p.premio_pct,
      meta,
      premio_degraus: p.premio_degraus,
      reserva_pct: p.reserva_pct,
      reserva_teto: p.reserva_teto,
      saldo_inicial: inicial,
    };
    return { v, ajustes, entrada, foraPorCliente };
  }

  /* ------------------------------------------------- fechamento mensal da bolsa */

  /** 1º mês comissional fechado: env ORCAMENTO_BOLSA_FECHAMENTO_DESDE ("AAAA-MM"); vazio ou inválido → 2026-11. */
  fechamentoDesde() {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec((process.env.ORCAMENTO_BOLSA_FECHAMENTO_DESDE ?? '').trim());
    return m ? { ano: Number(m[1]), mes: Number(m[2]) } : { ano: 2026, mes: 11 };
  }

  /**
   * Fecha o mês comissional (ano, mes) da bolsa de cada vendedor do atacado (ou só de `rep`):
   * gerado = a bolsa do mês pela leitura do card, com o piso, a linha e o teto em vigor ao fechar e a
   * meta do mês; saldo final = saldo inicial + gerado; a reserva (fechamentoDaBolsa) vira o saldo
   * inicial do mês seguinte; o prêmio sai do lucro acima da linha − reserva, como no card. Reexecutar recalcula; recusa se o mês seguinte já estiver fechado.
   * Vendedor cuja leitura falhou fica em `falhas`, sem linha gravada — reexecutar com `rep`.
   *
   * ponytail: o piso é o de quem fecha (pisoVigente de hoje). No dia 26 é o do mês que acabou;
   * reexecutar muito depois pode usar outro — fica gravado em `piso` para conferência.
   */
  async fecharMes(ano: number, mes: number, por: string, rep?: number) {
    if (!Number.isInteger(ano) || !Number.isInteger(mes) || mes < 1 || mes > 12) throw new BadRequestException('Informe ano e mês (1–12) do mês comissional.');
    if (rep != null && !(Number.isInteger(rep) && rep > 0)) throw new BadRequestException('rep: código do vendedor.');
    const mm = (a: number, m: number) => `${String(m).padStart(2, '0')}/${a}`;
    const desde = this.fechamentoDesde();
    const chave = ano * 12 + mes;
    if (chave < desde.ano * 12 + desde.mes) throw new BadRequestException(`O fechamento da bolsa começa em ${mm(desde.ano, desde.mes)}.`);
    const atual = mesComissional();
    const atrasados = atual.ano * 12 + atual.mes - chave;
    if (atrasados < 1) throw new BadRequestException(`O mês comissional ${mm(ano, mes)} ainda não terminou.`);
    const seguinte = mes === 12 ? { ano: ano + 1, mes: 1 } : { ano, mes: mes + 1 };
    const vendedores = rep != null ? [rep] : (await this.bi.vendedoresAtacado()).map((v) => v.rep_codigo);
    const jaFechados = (await this.db.bolsaMesDoPeriodo(seguinte.ano, seguinte.mes, rep)).filter((r) => r.fechado_em && vendedores.includes(r.rep_codigo));
    if (jaFechados.length) {
      throw new BadRequestException(`O mês ${mm(seguinte.ano, seguinte.mes)} já foi fechado (rep ${jaFechados.map((r) => r.rep_codigo).join(', ')}): o saldo inicial dele não pode mudar.`);
    }
    const p = this.parametros();
    const { teto } = this.tetoVigente();
    const periodo = periodoComissional(ano, mes);
    // o fechamento grava valor definitivo: lê sempre direto, sem cache
    const [{ piso, linha }, servicos] = await Promise.all([this.pisoVigente(periodo, true), this.servicosDoErp()]);
    // lotes e ajustes que cobrem vendas desde o início do mês fechado, com folga
    const lotes = await this.oportunidadesParaBolsa(atrasados + 2);
    const linhas: Array<ReturnType<typeof fechamentoDaBolsa> & { rep_codigo: number }> = [];
    const falhas: Array<{ rep_codigo: number; erro: string }> = [];
    // um vendedor por vez: cada leitura já faz várias consultas ao BI
    for (const r of vendedores) {
      try {
        const { entrada } = await this.entradaDoMes(r, periodo, { piso, linha, servicos, lotes, mesesAjuste: atrasados + 2, teto, direto: true });
        const f = fechamentoDaBolsa(calcularBolsa(entrada), p.reserva_pct, p.reserva_teto);
        await this.db.gravarFechamentoBolsa({ rep_codigo: r, ano, mes, ...f, piso, fechado_por: por }, seguinte);
        linhas.push({ rep_codigo: r, ...f });
      } catch (e) {
        falhas.push({ rep_codigo: r, erro: (e as Error).message });
        this.logger.error(`Fechamento da bolsa ${mm(ano, mes)} falhou (rep ${r}): ${(e as Error).message}`);
      }
    }
    const soma = (k: 'gerado' | 'reserva' | 'premio') => round2(linhas.reduce((s, l) => s + l[k], 0));
    this.logger.log(
      `Bolsa ${mm(ano, mes)} fechada por ${por}: ${linhas.length} vendedor(es), ${falhas.length} falha(s) · piso ${piso} · gerado R$ ${soma('gerado')} · reserva R$ ${soma('reserva')} · prêmio R$ ${soma('premio')}.`,
    );
    return { ano, mes, periodo, piso, linhas, falhas };
  }

  /** Linhas do fechamento do mês (todas ou só de `rep`), com o nome do vendedor. */
  async listarFechamento(ano: number, mes: number, rep?: number) {
    if (!Number.isInteger(ano) || !Number.isInteger(mes) || mes < 1 || mes > 12) throw new BadRequestException('Informe ano e mês (1–12) do mês comissional.');
    const [rows, vendedores] = await Promise.all([
      this.db.bolsaMesDoPeriodo(ano, mes, rep),
      this.bi.vendedoresAtacado().catch((e) => {
        this.logger.warn(`Nomes dos vendedores indisponíveis: ${(e as Error).message}`);
        return [] as Array<{ rep_codigo: number; rep_nome: string }>;
      }),
    ]);
    const nome = new Map(vendedores.map((v): [number, string] => [v.rep_codigo, v.rep_nome]));
    const n = (v: Prisma.Decimal | null) => (v == null ? null : Number(v));
    return rows.map((r) => ({
      rep_codigo: r.rep_codigo,
      rep_nome: nome.get(r.rep_codigo) ?? null,
      ano: r.ano,
      mes: r.mes,
      saldo_inicial: Number(r.saldo_inicial),
      gerado: n(r.gerado),
      saldo_final: n(r.saldo_final),
      reserva: n(r.reserva),
      meta: n(r.meta),
      atingimento: n(r.atingimento),
      premio_pct: n(r.premio_pct),
      premio_base: n(r.premio_base),
      premio: n(r.premio),
      piso: n(r.piso),
      fechado_em: r.fechado_em,
      fechado_por: r.fechado_por,
    }));
  }

  /** Quem fecha (ou refaz) o mês da bolsa: gestão de vendas (supervisão, gerência, direção). Devolve o nome para `fechado_por`. */
  async gestorDaBolsa(usuarioId: string | undefined) {
    const u = await this.db.usuarioPorRef(usuarioId);
    if (!u) throw new ForbiddenException('Usuário não identificado: entre de novo na intranet e tente outra vez.');
    if (!ehGestaoVendas(u)) throw new ForbiddenException('Só a supervisão e a gerência fecham o mês da bolsa.');
    return u.nome || u.codigo || u.id;
  }

  /**
   * O mês da bolsa do vendedor como o card lê: venda do BI (sem serviço, custo da bolsa, metade
   * da promoção) e o efetivo dos ajustes da bolsa negativa com NF no mês (orçamentos importados
   * nos últimos `mesesAjuste` meses). O extrato usa a mesma leitura para conferir com o card e
   * recebe junto o casamento usado (null se indisponível), para as linhas baterem com o card.
   * Só a venda do BI tem cache próprio aqui (1 minuto por vendedor, mês, piso e teto); casamento
   * e ajustes vêm dos seus caches. `direto` lê tudo sem cache.
   */
  private async mesDaBolsa(
    rep: number,
    periodo: { ano: number; mes: number },
    piso: number,
    servicos: number[],
    lotes: Parameters<OrcamentoBiRepository['bolsaVendedor']>[5],
    mesesAjuste: number,
    teto: TetoBolsa,
    direto = false,
  ) {
    const lerBi = () => this.bi.bolsaVendedor(rep, periodo.ano, periodo.mes, piso, servicos, lotes, teto);
    const [v, cas, ajustes] = await Promise.all([
      direto ? lerBi() : this.mesCache.ler(`${rep}|${periodo.ano}-${periodo.mes}|${piso}|${teto.corte}-${teto.pct}-${teto.desde}`, lerBi),
      this.casamentoDoRep(rep, direto).catch((e) => {
        this.logger.warn(`Casamento orçamento × NF indisponível (rep ${rep}): ${(e as Error).message}`);
        return null;
      }),
      this.efetivoAjustes(rep, mesesAjuste, piso, direto).then((ls) => ls.filter((l) => mesmoMes(l.emissao, periodo))),
    ]);
    // O BI só conhece a promoção do Celta: a do portal B2B (venda normal no
    // Celta) entra pela NF casada com o orçamento. O excedente do teto por linha vem do BI.
    const portal = this.absorvidoPromoPortalNoMes(cas, periodo, piso, servicos);
    // Liquidação/campanha da intranet fica fora da bolsa: o BI não a conhece, sai a parte casada.
    // Casamento indisponível → nenhum desconto.
    const fora = cas ? descontoForaBolsaNoMes(cas.linhas, cas.porLinha, (d) => mesmoMes(d, periodo), piso, servicos, teto) : null;
    const mes = {
      ...v,
      venda_liquida: v.venda_liquida - (fora?.venda_liquida ?? 0),
      custo: v.custo - (fora?.custo ?? 0),
      excedente: v.excedente - (fora?.excedente ?? 0),
      absorvido: v.absorvido + portal - (fora?.absorvido ?? 0),
    };
    return [mes, ajustes, cas, fora?.porCliente ?? new Map<number, { venda_liquida: number; custo: number; excedente: number }>()] as const;
  }

  private mesCache = new CacheVelho<Awaited<ReturnType<OrcamentoBiRepository['bolsaVendedor']>>>(60_000);
  private clientesCache = new CacheVelho<Awaited<ReturnType<OrcamentoBiRepository['bolsaPorCliente']>>>(60_000);
  private celulasCache = new CacheVelho<Awaited<ReturnType<OrcamentoBiRepository['celulasComissao']>>>(60_000);

  /**
   * Metade do negativo das vendas do mês em promoção do PORTAL B2B: NF casada
   * com item de orçamento FECHADO em promoção do portal, a mesma conta do BI
   * para a promoção do Celta. Casamento indisponível → 0 (a bolsa não cai).
   * A fração do portal é disjunta da fora da bolsa (liquidação/campanha): uma unidade casada
   * leva uma marca só, então a parte fora da bolsa não entra aqui.
   */
  private absorvidoPromoPortalNoMes(c: Awaited<ReturnType<OrcamentoService['casamentoDoRep']>> | null, periodo: { ano: number; mes: number }, piso: number, servicos: number[]) {
    if (!c) return 0;
    const fora = new Set(servicos);
    let total = 0;
    c.linhas.forEach((l, i) => {
      if (l.devolucao || l.promocao || fora.has(l.pro_codigo) || !mesmoMes(l.emissao, periodo)) return;
      const promo_portal = fracaoPromoPortal(l.quantidade, c.porLinha.get(i) ?? []);
      if (!promo_portal) return;
      total += valoresLinha({ liquido: l.liquido, custo_bolsa: 0, custo_produto: l.custo_produto, promocao: false, servico: false, preco_tabela: 0, ajuste: 0, promo_portal }, piso).absorvido;
    });
    return total;
  }

  /** Códigos de serviço (subtipo 09) no ERP; indisponível → lista vazia (o serviço fica na bolsa). */
  private servicosDoErp() {
    return this.erp.codigosDeServico().catch((e) => {
      this.logger.warn(`Serviços do ERP indisponíveis (ficam na bolsa): ${(e as Error).message}`);
      return [] as number[];
    });
  }

  private canalCache = new CacheVelho<Awaited<ReturnType<OrcamentoBiRepository['bolsaVendedor']>>>(60_000);

  /**
   * Venda do canal atacado no mês (mesma leitura da bolsa do vendedor, sem filtro de vendedor),
   * com cache de 1 minuto; vencido, a leitura espera o BI.
   */
  private canalMtd(periodo: { ano: number; mes: number }, piso: number, servicos: number[], lotes: Parameters<OrcamentoBiRepository['bolsaVendedor']>[5], teto: TetoBolsa) {
    const chave = `${periodo.ano}-${periodo.mes}-${piso}-${teto.corte}-${teto.pct}-${teto.desde}`;
    return this.canalCache.ler(chave, () => this.bi.bolsaVendedor(null, periodo.ano, periodo.mes, piso, servicos, lotes, teto));
  }

  /** Saldo da bolsa do CANAL atacado (todos os vendedores) no mês; leitura do BI indisponível → null. */
  private saldoCanal(periodo: { ano: number; mes: number }, piso: number, linha: number, servicos: number[], lotes: Parameters<OrcamentoBiRepository['bolsaVendedor']>[5], teto: TetoBolsa): Promise<number | null> {
    return this.canalMtd(periodo, piso, servicos, lotes, teto).then(
      (c) => calcularBolsa({ receita_mtd: c.venda_liquida, custo_mtd: c.custo, desconto_mtd: c.desconto, absorvido_mtd: c.absorvido, excedente_mtd: c.excedente, piso, linha }).saldo,
      (e) => {
        this.logger.warn(`Bolsa do canal indisponível: ${(e as Error).message}`);
        return null;
      },
    );
  }

  /** Bolsa do canal atacado no mês comissional, a mesma da tela do orçamento (sem orçamento em edição). */
  async bolsaCanal(periodo: { ano: number; mes: number }): Promise<number | null> {
    const { teto } = this.tetoVigente();
    const [{ piso, linha }, servicos, lotes] = await Promise.all([this.pisoVigente(periodo), this.servicosDoErp(), this.oportunidadesParaBolsa(2)]);
    return this.saldoCanal(periodo, piso, linha, servicos, lotes, teto);
  }

  /**
   * Piso da bolsa em vigor: pela DRE (custo + fixas + variáveis reais → 4%), pelo
   * degrau de volume do canal, ou fixo. Nos modos dre/degrau a linha dos 4% é o
   * próprio piso: saldo retido = lucro a mais. A leitura do BI fica 10 minutos em
   * cache por mês; `direto` lê sem cache.
   */
  private async pisoVigente(periodo: { ano: number; mes: number }, direto = false) {
    const p = this.parametros();
    const ler = () => this.leituraDoPiso(periodo);
    // a queda da DRE derruba para o piso fixo só nesta leitura: o fixo não fica guardado
    const { vol, dre } = await (direto ? ler() : this.pisoCache.ler(`${periodo.ano}-${periodo.mes}`, ler)).catch((e) => {
      if (p.bolsa_modo !== 'dre') throw e;
      this.logger.warn(`DRE do canal indisponível — piso cai para o fixo: ${(e as Error).message}`);
      return { vol: null, dre: null };
    });
    const pisoDre = dre ? pisoPorDre(dre, p.bolsa_dre_meses, p.meta_resultado) : null;
    const degrau = vol ? pisoPorVolume(p.bolsa_degraus, vol.media_mes) : null;
    const piso = pisoDre ? pisoDre.piso : degrau ? degrau.piso : p.bolsa_piso;
    const linha = pisoDre || degrau || !(p.linha_4pct > 0) ? piso : p.linha_4pct;
    return { piso, linha, pisoDre, degrau, vol };
  }

  private pisoCache = new CacheVelho<Awaited<ReturnType<OrcamentoService['leituraDoPiso']>>>(10 * 60_000);

  /** Leitura do BI que define o piso (volume do canal no modo degrau, DRE no modo dre); lança se o BI falhar. Cache de 10 minutos em pisoVigente. */
  private async leituraDoPiso(periodo: { ano: number; mes: number }) {
    const p = this.parametros();
    const [vol, dre] = await Promise.all([
      p.bolsa_modo === 'degrau' ? this.bi.volumeCanal3m(periodo.ano, periodo.mes) : Promise.resolve(null),
      p.bolsa_modo === 'dre' ? this.bi.dreCanalMensal(p.bolsa_dre_meses) : Promise.resolve(null),
    ]);
    return { vol, dre };
  }

  /**
   * Bolsa que UM cliente gerou para o vendedor nos `n` meses comissionais fechados
   * antes do atual (mais recente primeiro), com o total. Mês sem venda sai zerado,
   * para a relação ter sempre `n` linhas.
   *
   * ponytail: todos os meses usam o piso de HOJE — o piso de cada mês passado
   * dependeria da DRE/volume daquela data, que a leitura atual não reconstrói.
   * Serve para comparar o cliente mês a mês; não é o valor apurado no fechamento.
   * Se precisar do apurado, calcular o piso por mês a partir de dreCanalMensal.
   */
  async bolsaCliente(rep: number, cli: number, n = 6) {
    const meses = Math.min(12, Math.max(1, Math.trunc(n) || 6));
    const periodo = mesComissional();
    const chaves = mesesAnteriores(periodo.ano, periodo.mes, meses);
    // o piso entra no excedente do teto por linha (BI) — por isso vem antes da leitura
    const [{ piso }, lotes] = await Promise.all([this.pisoVigente(periodo), this.oportunidadesParaBolsa(meses + 1)]);
    const rows = await this.bi.bolsaClienteMensal(rep, cli, chaves[chaves.length - 1], chaves[0], lotes, piso, this.tetoVigente().teto);
    const ajustes = (await this.efetivoAjustes(rep, meses + 2, piso)).filter((l) => l.cli_codigo === cli);
    const linhas = chaves.map(({ ano, mes }) => {
      const r = rows.find((x) => x.ano === ano && x.mes === mes);
      const venda = r?.venda_liquida ?? 0, custo = r?.custo ?? 0;
      const ajuste = ajustes.filter((l) => mesmoMes(l.emissao, { ano, mes })).reduce((s, l) => s + l.efetivo, 0);
      return {
        ano,
        mes,
        venda_liquida: round2(venda),
        desconto: round2(r?.desconto ?? 0),
        saldo: round2(venda - custo * piso + ajuste - (r?.excedente ?? 0)),
      };
    });
    return {
      piso,
      meses: linhas,
      total: round2(linhas.reduce((s, l) => s + l.saldo, 0)),
    };
  }

  /* ------------------------------------------ retorno de venda perdida */

  /**
   * Códigos ativos e com estoque (empresa 3) da marca exata (sem diferenciar maiúsculas):
   * a busca do ERP é "começa com", então "BOSCH" também traria "BOSCH CAR". `truncado` =
   * a busca bateu no limite e pode haver mais produtos.
   */
  async produtosDaMarca(marca: string, limite = 500) {
    const { produtos, truncado } = await this.erp.buscarProdutos(marca, { campo: 'marca', comEstoque: true, limite, estrito: true });
    const alvo = marca.trim().toUpperCase();
    return { codigos: produtos.filter((p) => (p.MARCA ?? '').trim().toUpperCase() === alvo).map((p) => p.PRO_CODIGO), truncado };
  }

  /** Saldo disponível (empresa 3, sem cache) e inativo por produto; código ausente = desconhecido. */
  async saldosPorCodigo(codigos: number[]): Promise<Map<number, { saldo: number; inativo: boolean; descricao: string | null }>> {
    const ps = await this.erp.produtosPorCodigo(codigos);
    return new Map(ps.map((p) => [p.PRO_CODIGO, { saldo: p.ESTOQUE_DISPONIVEL, inativo: p.INATIVO === 'S', descricao: p.PRO_DESCRICAO || null }]));
  }

  /** Linhas de NF (venda e devolução) do atacado dos pares cliente + produto desde `desdeYmd` (YYYY-MM-DD). */
  async vendasPorPar(pares: { cli_codigo: number; pro_codigo: number }[], desdeYmd: string) {
    const linhas = await this.bi.linhasNfAjuste(pares, desdeYmd.replace(/-/g, ''));
    return linhas.map(({ cli_codigo, pro_codigo, emissao, devolucao, quantidade, liquido }) => ({ cli_codigo, pro_codigo, emissao, devolucao, quantidade, liquido }));
  }

  /* --------------------------------------------- venda perdida pela pesquisa */

  /**
   * F7 na pesquisa: venda perdida do item sem saldo, quantidade 1, sem precisar do orçamento.
   * Só vale com disponível zero e nada aguardando liberação (peça já na loja em conferência
   * conta como saldo); serviço não tem saldo. Similar com saldo exige justificativa, como no Fechou.
   */
  async vendaPerdidaPesquisa(dto: VendaPerdidaPesquisaDto) {
    const [p] = await this.erp.produtosPorCodigo([dto.pro_codigo]);
    if (!p) throw new NotFoundException(`Produto ${dto.pro_codigo} não encontrado na empresa 3.`);
    if (ehServico(p.SUBTIPO)) throw new BadRequestException('Serviço não tem saldo: não é venda perdida.');
    const { saldoPor } = await this.saldoComLiberacao([p.PRO_CODIGO], await this.enriquecer([p], null, dto.cli_codigo));
    if ((saldoPor.get(p.PRO_CODIGO) ?? 0) > 0) throw new BadRequestException(p.ESTOQUE_DISPONIVEL > 0 ? 'Item tem saldo.' : 'Item chega em breve (aguardando liberação).');
    const similar = dto.similar_disponivel?.trim() || null;
    const justificativa = dto.justificativa?.trim() || null;
    if (similar && !justificativa) throw new BadRequestException('Há similar com saldo: justifique a venda perdida.');
    const usuario = { usuario_id: dto.usuario_id ?? null, usuario_nome: dto.usuario_nome ?? null };
    if (dto.orcamento_id) {
      const o = await this.db.obter(dto.orcamento_id).catch(() => null);
      if (o) {
        await this.db.registrarVendaPerdida(o, [{ pro_codigo: p.PRO_CODIGO, descricao: p.PRO_DESCRICAO, quantidade: 1, similar_disponivel: similar, justificativa }], dto);
        return { pro_codigo: p.PRO_CODIGO, orcamento_id: o.id };
      }
    }
    const r = await this.db.registrarVendaPerdidaPesquisa({ cli_codigo: dto.cli_codigo, rep_codigo: dto.rep_codigo ?? null, pro_codigo: p.PRO_CODIGO, descricao: p.PRO_DESCRICAO, similar_disponivel: similar, justificativa, ...usuario });
    return { pro_codigo: p.PRO_CODIGO, orcamento_id: null, id: r.id };
  }

  /* ------------------------------------------------- compra de oportunidade */

  private apuracaoOportunidadeEm = 0;

  /**
   * Conta as unidades vendidas de cada lote aberto (BI: todos os canais, devolução
   * desconta) e encerra o lote que chegou à quantidade. Roda no máximo a cada 10 min,
   * puxado pela leitura da bolsa e da lista — não há job. Falha do BI não derruba a
   * bolsa: o lote segue como estava.
   * ponytail: o lote que acaba hoje encerra hoje, e as vendas de hoje voltam ao custo
   * real; para dar o dia inteiro ao lote seria preciso encerrar amanhã.
   */
  private async apurarOportunidades() {
    if (Date.now() - this.apuracaoOportunidadeEm < 10 * 60_000) return;
    this.apuracaoOportunidadeEm = Date.now();
    try {
      const abertas = await this.db.oportunidadesAbertas();
      if (!abertas.length) return;
      // o lote é o que ainda está na prateleira: acaba pela contagem de vendas OU quando o estoque zera
      const [vendidas, produtos] = await Promise.all([
        this.bi.unidadesVendidasDesde(abertas.map((o) => ({ pro_codigo: o.pro_codigo, desde: o.vigente_de.toISOString().slice(0, 10).replace(/-/g, '') }))),
        this.erp.produtosPorCodigo(abertas.map((o) => o.pro_codigo)),
      ]);
      const estoque = new Map<number, number>(produtos.map((p) => [p.PRO_CODIGO, p.ESTOQUE_DISPONIVEL]));
      await this.db.apurarOportunidades(
        abertas.map((o) => {
          const v = vendidas.get(o.pro_codigo) ?? 0;
          const e = estoque.get(o.pro_codigo);
          return { id: o.id, vendida: v, encerrar: v >= o.quantidade - 1e-6 || (e != null && e <= 0) };
        }),
      );
    } catch (e) {
      this.logger.warn(`Apuração dos lotes de oportunidade falhou: ${(e as Error).message}`);
    }
  }

  /** Lotes que cobrem vendas dos últimos `meses` meses — o que a bolsa lê do BI precisa para trocar o custo. */
  private async oportunidadesParaBolsa(meses: number) {
    await this.apurarOportunidades();
    const desde = new Date();
    desde.setMonth(desde.getMonth() - meses);
    return this.db.oportunidadesDesde(desde).catch((e) => {
      this.logger.warn(`Lotes de oportunidade indisponíveis (bolsa usa o custo real): ${(e as Error).message}`);
      return [];
    });
  }

  /**
   * Nota de compra para a tela: itens da nota (NF-e da empresa 1 ou avulsa da 3) com custo de reposição,
   * preço de tabela 2 e estoque da empresa 3, a sobra a preço de tabela e o lote
   * vigente do produto, se houver. Mais de uma nota com o número → a tela escolhe.
   */
  async notaCompra(f: { numero?: number; fornecedor?: number; chave?: string }) {
    if (!f.numero && !f.chave) throw new BadRequestException('Informe o número da nota (e o fornecedor) ou a chave de 44 dígitos.');
    const notas = await this.erp.notasEntrada(f);
    if (!notas.length) throw new NotFoundException('Nota de compra não encontrada: só NF-e lançada na empresa 1 ou nota avulsa (sem chave) lançada na empresa 3.');
    if (notas.length > 1) return { notas, nota: null, piso: null, itens: [] };
    const nota = notas[0];
    const [itens, { piso }] = await Promise.all([this.erp.itensNotaEntrada(nota.empresa, nota.nfe), this.pisoVigente(mesComissional())]);
    const codigos = itens.map((i) => i.pro_codigo);
    const [produtos, vigentes] = await Promise.all([this.erp.produtosPorCodigo(codigos), this.db.oportunidadesVigentes(codigos)]);
    const porCodigo = new Map(produtos.map((p) => [p.PRO_CODIGO, p]));
    return {
      notas,
      nota,
      piso,
      pct_padrao: PCT_VENDEDOR_PADRAO,
      itens: itens.map((i) => {
        const p = porCodigo.get(i.pro_codigo);
        const custo = p && p.PRECO_CUSTO > 0 ? p.PRECO_CUSTO : null;
        const preco = p ? precoOportunidade(p) : null;
        const preco_tabela = preco?.preco ?? 0;
        const sobra = custo != null && preco_tabela > 0 ? custoParaBolsa(custo, preco_tabela, piso, PCT_VENDEDOR_PADRAO).sobra : null;
        const estoque_disponivel = p?.ESTOQUE_DISPONIVEL ?? 0;
        return {
          ...i,
          descricao: p?.PRO_DESCRICAO ?? i.descricao,
          na_empresa_3: !!p,
          custo,
          preco_tabela,
          preco_varejo: preco?.coluna === 'PRECO_VENDA',
          estoque_disponivel,
          // o lote coberto é o que ainda está na prateleira: nunca mais do que a nota trouxe
          lote: Math.max(0, Math.min(i.quantidade, estoque_disponivel)),
          sobra,
          vigente: vigentes.get(i.pro_codigo) ?? null,
        };
      }),
    };
  }

  /** Registra o lote de cada item com o custo/tabela/piso de HOJE; lote aberto do mesmo produto encerra. */
  async registrarOportunidades(dto: RegistrarOportunidadeDto) {
    const codigos = dto.itens.map((i) => i.pro_codigo);
    const [produtos, { piso }] = await Promise.all([this.erp.produtosPorCodigo(codigos), this.pisoVigente(mesComissional())]);
    const porCodigo = new Map(produtos.map((p) => [p.PRO_CODIGO, p]));
    const erros: string[] = [];
    const linhas: Parameters<OrcamentoPrismaRepository['registrarOportunidades']>[0] = [];
    for (const i of dto.itens) {
      const p = porCodigo.get(i.pro_codigo);
      const pct = Number(i.pct_vendedor);
      if (!p) { erros.push(`Produto ${i.pro_codigo} não existe na empresa 3.`); continue; }
      if (!(pct >= 0 && pct <= 1)) { erros.push(`${p.PRO_DESCRICAO}: a parte do vendedor deve ficar entre 0 e 100%.`); continue; }
      const precoTabela = precoOportunidade(p).preco;
      if (!(p.PRECO_CUSTO > 0) || !(precoTabela > 0)) { erros.push(`${p.PRO_DESCRICAO}: sem custo ou sem preço de venda — não há sobra a repartir.`); continue; }
      // lote = o que da nota ainda está em estoque hoje (a tela não edita isso)
      const quantidade = Math.min(Number(i.quantidade), p.ESTOQUE_DISPONIVEL);
      if (!(quantidade > 0)) { erros.push(`${p.PRO_DESCRICAO}: sem estoque hoje — não há lote a cobrir.`); continue; }
      const c = custoParaBolsa(p.PRECO_CUSTO, precoTabela, piso, pct);
      linhas.push({
        pro_codigo: i.pro_codigo,
        descricao: p.PRO_DESCRICAO ?? null,
        nfe: dto.nfe ?? null,
        nota_fiscal: dto.nota_fiscal ?? null,
        for_codigo: dto.for_codigo ?? null,
        for_nome: dto.for_nome ?? null,
        quantidade,
        custo_nota: i.custo_nota ?? null,
        custo: p.PRECO_CUSTO,
        preco_tabela: precoTabela,
        piso,
        pct_vendedor: pct,
        custo_bolsa: c.custo_bolsa,
        criado_por: dto.criado_por ?? null,
      });
    }
    if (erros.length) throw new BadRequestException(erros);
    if (!linhas.length) throw new BadRequestException('Nenhum item para registrar.');
    const r = await this.db.registrarOportunidades(linhas);
    this.apuracaoOportunidadeEm = 0;
    return r;
  }

  /** Lotes registrados (vigentes primeiro) com vendidas, restantes, estoque atual e a repartição da sobra. */
  async listarOportunidades() {
    await this.apurarOportunidades();
    const rows = await this.db.listarOportunidades();
    const abertos = rows.filter((r) => !r.encerrado_em).map((r) => r.pro_codigo);
    const produtos = abertos.length ? await this.erp.produtosPorCodigo(abertos).catch(() => [] as ProdutoErp[]) : [];
    const estoque = new Map<number, number>(produtos.map((p) => [p.PRO_CODIGO, p.ESTOQUE_DISPONIVEL]));
    return rows.map((r) => {
      const c = custoParaBolsa(r.custo, r.preco_tabela, r.piso, r.pct_vendedor);
      const e = estoque.get(r.pro_codigo) ?? null;
      // o que resta do lote é o que ainda está na prateleira, nunca mais do que a nota menos o vendido
      const restante = r.encerrado_em ? 0 : Math.max(0, Math.min(r.quantidade - r.vendida, e ?? Infinity));
      return { ...r, sobra: c.sobra, vendedor: c.vendedor, reserva: c.reserva, restante, estoque_disponivel: e };
    });
  }

  /** Muda a parte do vendedor do lote aberto (custo/tabela/piso do registro ficam), ou encerra. */
  async alterarOportunidade(id: number, dto: AlterarOportunidadeDto) {
    const atual = await this.db.oportunidade(id);
    if (!atual) throw new NotFoundException('Registro não encontrado.');
    if (atual.encerrado_em) throw new BadRequestException('Lote encerrado: para voltar a valer, registre a nota de novo.');
    if (dto.encerrar) {
      const d = new Date();
      return this.db.alterarOportunidade(id, { encerrado_em: new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate())) });
    }
    const pct = dto.pct_vendedor ?? atual.pct_vendedor;
    if (!(pct >= 0 && pct <= 1)) throw new BadRequestException('A parte do vendedor deve ficar entre 0 e 100%.');
    const c = custoParaBolsa(atual.custo, atual.preco_tabela, atual.piso, pct);
    const r = await this.db.alterarOportunidade(id, { pct_vendedor: pct, custo_bolsa: c.custo_bolsa });
    this.apuracaoOportunidadeEm = 0;
    return r;
  }

  /* ------------------------------------------------------------ produtos */

  /** Enriquecimento comum: régua, exceção, giro, último preço do cliente, equivalente. */
  private async enriquecer(produtos: ProdutoErp[], tabelaPreco: string | null, cli?: number, portal?: PromosPortal): Promise<ProdutoOrcamento[]> {
    if (!produtos.length) return [];
    const codigos = produtos.map((p) => p.PRO_CODIGO);
    // Fonte da promoção do atacado (2/5), escolhida na tela Estoque › Promoções: Celta (padrão) ou só as
    // ofertas da intranet (ven_oferta_item). A promoção do portal congelada no orçamento vale nas duas.
    const ofertasIntranet = ehTabelaAtacado(tabelaPreco) && (await this.ofertas.fonteIntranet());
    const [regua, volume, excecoes, giro, ultimos, comGrupo, promos, oportunidades] = await Promise.all([
      this.db.regua(),
      this.db.volume(),
      this.db.excecoes(codigos),
      this.db.giro(codigos).catch((e) => {
        this.logger.warn(`Giro indisponível: ${(e as Error).message}`);
        return new Map<number, GiroItem>();
      }),
      cli
        ? this.bi.ultimosPrecosCliente(cli, codigos).catch(() => [])
        : Promise.resolve([] as Awaited<ReturnType<OrcamentoBiRepository['ultimosPrecosCliente']>>),
      this.db.temGrupo(codigos),
      ofertasIntranet ? Promise.resolve(new Map<number, PromocaoItem>()) : this.erp.promocoesVigentes(codigos, tabelaPreco).catch((e) => {
        this.logger.warn(`Promoções indisponíveis: ${(e as Error).message}`);
        return new Map<number, PromocaoItem>();
      }),
      this.db.oportunidadesVigentes(codigos).catch((e) => {
        this.logger.warn(`Lotes de oportunidade indisponíveis (bolsa usa o custo real): ${(e as Error).message}`);
        return new Map<number, { custo_bolsa: number }>();
      }),
    ]);
    const ultimoPor = new Map(ultimos.map((u) => [u.pro_codigo, u]));
    comPromosDoPortal(promos, portal);
    if (ofertasIntranet) {
      try {
        const aprovados = await this.ofertas.aprovadosDosProdutos(codigos);
        const idsOferta = aprovados.map((o) => o.id);
        const [vendidas, doCliente] = await Promise.all([
          this.ofertas.vendidas(idsOferta),
          cli ? this.ofertas.vendidasDoCliente(idsOferta, cli) : Promise.resolve(new Map<number, number>()),
        ]);
        // saldo dos pares: o dos próprios produtos quando estão na lista; os demais, uma leitura do ERP
        const saldoPar = new Map(produtos.map((p) => [p.PRO_CODIGO, Number(p.ESTOQUE_DISPONIVEL)]));
        const faltantes = [...new Set(aprovados.map((o) => o.par_pro_codigo).filter((c): c is number => c != null && !saldoPar.has(c)))];
        if (faltantes.length) for (const p of await this.erp.produtosPorCodigo(faltantes)) saldoPar.set(p.PRO_CODIGO, Number(p.ESTOQUE_DISPONIVEL));
        comOfertas(promos, aprovados.map((o) => ({ ...o, vendidas: vendidas.get(o.id)?.qtd ?? 0, vendidas_cliente: doCliente.get(o.id) ?? 0 })), produtos, tabelaPreco, hojeYmd(), saldoPar);
      } catch (e) {
        this.logger.warn(`Ofertas da intranet indisponíveis: ${(e as Error).message}`);
      }
    }
    return produtos.map((p) =>
      this.montarProduto(p, tabelaPreco, regua, volume, excecoes.get(p.PRO_CODIGO) ?? null, giro.get(p.PRO_CODIGO) ?? null, ultimoPor.get(p.PRO_CODIGO) ?? null, comGrupo.has(p.PRO_CODIGO), promos.get(p.PRO_CODIGO) ?? null, oportunidades.get(p.PRO_CODIGO) ?? null),
    );
  }

  private montarProduto(
    p: ProdutoErp,
    tabelaPreco: string | null,
    regua: RegraFaixa[],
    volume: FaixaVolume[],
    excecao: Parameters<typeof avaliarItem>[0]['excecao'],
    giro: GiroItem | null,
    ultimo: { dt_emissao: string; unitario: number; quantidade: number } | null,
    temEquivalente: boolean,
    promo: PromocaoItem | null,
    oportunidade: { custo_bolsa: number } | null,
  ): ProdutoOrcamento {
    // Serviço (subtipo 09) não traz preço de tabela: o vendedor informa o valor no orçamento.
    const tabela = ehServico(p.SUBTIPO) ? { coluna: colunaTabela(tabelaPreco), preco: 0, fallback: false } : precoDaTabela(p as unknown as Record<string, unknown>, tabelaPreco);
    // Item em promoção vigente na tabela do cliente: o preço É o promocional e
    // não há desconto por cima dele — o mínimo é o próprio preço. Cliente fora do
    // atacado é varejo: sem preço na tabela dele, a promoção do balcão VALE.
    const precoPromo = promo == null ? null : promo.valor ?? (!ehTabelaAtacado(tabelaPreco) ? promo.valor_balcao : null);
    const aplica = precoPromo != null;
    const preco = aplica ? { coluna: 'PROMOCAO', preco: precoPromo as number, fallback: false } : tabela;
    const custo = p.PRECO_CUSTO > 0 ? p.PRECO_CUSTO : null;
    // Avaliação da régua sobre a tabela NORMAL do cliente: é a que vale sem
    // promoção e a que volta quando o vendedor escolhe vender fora dela.
    const avaliacaoNormal = avaliarItem({
      custo,
      preco_tabela: tabela.preco,
      subgrp_codigo: p.SUBGRP_CODIGO,
      descricao: p.PRO_DESCRICAO,
      excecao,
      regua,
      volume,
      piso_item: this.parametros().piso_item,
    });
    let avaliacao = avaliacaoNormal;
    if (aplica && promo) {
      const fim = promo.data_final.split('-').reverse().join('/');
      avaliacao = avaliacaoFechada(avaliacaoNormal, precoPromo as number, `${promo.oferta ? 'Oferta' : 'Promoção'} "${promo.descricao}" até ${fim}: preço fechado, sem desconto.`);
    }
    return {
      pro_codigo: p.PRO_CODIGO,
      descricao: p.PRO_DESCRICAO,
      referencia: p.REFERENCIA,
      ref_fabricante: p.REF_FABRICANTE,
      ref_fornecedor: p.REF_FORNECEDOR,
      unidade: p.UNIDADE,
      aplicacoes: p.APLICACOES,
      ncm: p.NCM,
      localizacao: p.LOCALIZACAO,
      marca: p.MARCA,
      grupo: p.GRUPO,
      subgrupo: p.SUBGRUPO,
      subgrp_codigo: p.SUBGRP_CODIGO,
      inativo: p.INATIVO === 'S',
      servico: ehServico(p.SUBTIPO),
      comercializavel: p.COMERCIALIZAVEL !== 'N',
      estoque_disponivel: p.ESTOQUE_DISPONIVEL,
      estoque_reservado: p.ESTOQUE_RESERVADO,
      estoque_fora: p.ESTOQUE_FORA_ESTABELECIMENTO,
      estoque_terceiros: p.ESTOQUE_EM_TERCEIROS,
      custo,
      custo_bolsa: oportunidade && custo != null ? oportunidade.custo_bolsa : null,
      preco_tabela: preco.preco,
      preco_original: tabela.preco,
      tabela_coluna: preco.coluna,
      preco_fallback: preco.fallback,
      preco_venda: p.PRECO_VENDA,
      preco_tabela_2: p.PRECO2,
      preco_tabela_5: p.PRECO5,
      grupo_chave: null,
      principal: false,
      avaliacao,
      excecao_motivo: excecao?.motivo ?? null,
      giro: giro ? { curva_abc: giro.curva_abc, categoria_saldo_atual: giro.categoria_saldo_atual, tempo_medio_saldo_atual: giro.tempo_medio_saldo_atual, tendencia_label: giro.tendencia_label, group_id: giro.group_id, grupo_chave: giro.grupo_chave, demanda_media_dia: giro.demanda_media_dia, estoque_min_sugerido: giro.estoque_min_sugerido, qtd_varejo_12m: giro.qtd_varejo_12m, qtd_atacado_12m: giro.qtd_atacado_12m, venda_perdida_12m: giro.venda_perdida_12m } : null,
      ultimo_preco_cliente: ultimo ? { dt_emissao: ultimo.dt_emissao, unitario: ultimo.unitario, quantidade: ultimo.quantidade } : null,
      tem_equivalente: temEquivalente,
      promocao:
        aplica && promo
          ? {
              codigo: promo.prom_codigo,
              descricao: promo.descricao,
              data_final: promo.data_final,
              somente_avista: promo.somente_avista,
              ...(promo.oferta ? (({ item_id, ...resto }) => ({ oferta_item_id: item_id, ...resto }))(promo.oferta) : {}),
            }
          : null,
      promocao_balcao:
        !aplica && promo && promo.valor_balcao != null
          ? { codigo: promo.prom_codigo, descricao: promo.descricao, data_final: promo.data_final, de: p.PRECO_VENDA, por: promo.valor_balcao }
          : null,
      sem_promocao: aplica ? { preco_tabela: tabela.preco, tabela_coluna: tabela.coluna, preco_fallback: tabela.fallback, avaliacao: avaliacaoNormal } : null,
    };
  }

  async buscarProdutos(q: string, tabelaPreco: string | null, cli?: number, limite = 30) {
    const { produtos } = await this.erp.buscarProdutos(q, { modo: q.includes('%') ? 'comeca' : 'contem', limite });
    return this.enriquecer(produtos, tabelaPreco, cli);
  }

  /**
   * Pesquisa no padrão da EST012: filtros da tela + os SIMILARES encadeados.
   * Cada resultado é agrupado com os membros do seu grupo de similares (mesma
   * descrição e linha de marca); o `principal` é o de maior saldo do grupo, e
   * os demais vêm logo abaixo dele, em ordem de saldo. Itens sem grupo são
   * grupos de um só.
   */
  async pesquisar(q: string, tabelaPreco: string | null, cli: number | undefined, o: OpcoesBusca & { equivalentes?: boolean }) {
    const { produtos: achados, truncado } = await this.erp.buscarProdutos(q, o);
    const limite = o.limite ?? 60;
    if (!achados.length) return { itens: [] as ProdutoOrcamento[], truncado: false, limite };
    const codigos = achados.map((p) => p.PRO_CODIGO);
    const grupos = o.equivalentes === false ? [] : await this.db.gruposDe(codigos).catch((e) => {
      this.logger.warn(`Grupos de similares indisponíveis: ${(e as Error).message}`);
      return [] as Array<{ pro_codigo: number; chave: string }>;
    });
    const chavePor = new Map(grupos.map((g) => [g.pro_codigo, g.chave]));
    const extras = grupos.map((g) => g.pro_codigo).filter((c) => !codigos.includes(c));
    const extrasErp = extras.length ? await this.erp.produtosPorCodigo(extras) : [];
    // Similar que não passou nos filtros da tela (inativo / sem saldo) não entra.
    const extrasOk = extrasErp.filter((p) => (o.inativos || p.INATIVO !== 'S') && (!o.comEstoque || p.ESTOQUE_DISPONIVEL > 0) && (!o.comercializavel || p.COMERCIALIZAVEL !== 'N'));
    const todos = await this.enriquecer([...achados, ...extrasOk], tabelaPreco, cli);
    for (const p of todos) p.grupo_chave = chavePor.get(p.pro_codigo) ?? `solo:${p.pro_codigo}`;
    // selo "venda perdida hoje": o vendedor não registra a mesma perda duas vezes sem querer
    if (cli) {
      const perdidas = await this.db.vendasPerdidasHoje(cli, todos.map((p) => p.pro_codigo)).catch(() => new Set<number>());
      for (const p of todos) p.venda_perdida_hoje = perdidas.has(p.pro_codigo);
    }

    // Ordem: grupos na ordem em que apareceram na busca; dentro do grupo, o
    // principal (maior saldo; empate = menor código) e depois os similares por saldo.
    const ordemGrupo = new Map<string, number>();
    for (const p of todos) if (!ordemGrupo.has(p.grupo_chave!)) ordemGrupo.set(p.grupo_chave!, ordemGrupo.size);
    const porGrupo = new Map<string, ProdutoOrcamento[]>();
    for (const p of todos) porGrupo.set(p.grupo_chave!, [...(porGrupo.get(p.grupo_chave!) ?? []), p]);
    const saida: ProdutoOrcamento[] = [];
    for (const [chave] of [...ordemGrupo.entries()].sort((a, b) => a[1] - b[1])) {
      const membros = (porGrupo.get(chave) ?? []).sort((a, b) => b.estoque_disponivel - a.estoque_disponivel || a.pro_codigo - b.pro_codigo);
      membros.forEach((m, i) => { m.principal = i === 0; });
      saida.push(...membros);
    }
    return { itens: saida, truncado, limite };
  }

  /**
   * Orçamentos ATIVOS do cliente — o que o vendedor vê ao apertar Orçar na
   * Estação: os da intranet em aberto (rascunho/enviado/aprovação, dentro da
   * validade) e os do Celta ainda vigentes (sem venda e sem motivo de perda).
   * Orçamento do Celta já importado para a intranet não aparece duas vezes
   * (o import grava "Celta <nº>" na observação).
   */
  async ativos(cli: number): Promise<{ intranet: any[]; celta: OrcamentoCelta[] }> {
    const hoje = hojeYmd();
    const ymd = (v: unknown) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);
    const [lista, celta] = await Promise.all([
      this.db.listar({ cli_codigo: cli, pageSize: 50 }),
      this.erp.orcamentosCeltaAtivos(cli).catch(() => [] as OrcamentoCelta[]),
    ]);
    const intranet = (lista.itens as any[]).filter((o) => {
      if (!['RASCUNHO', 'ENVIADO', 'APROVACAO', 'ADIADO'].includes(o.status)) return false;
      const v = ymd(o.validade);
      return !v || v >= hoje;
    });
    const comDesfecho = await this.db.celtaComDesfecho(celta.map((o) => o.orcamento)).catch(() => new Set<number>());
    const importados = new Set<number>();
    for (const o of intranet) for (const m of String(o.observacao ?? '').matchAll(/Celta (\d+)/g)) importados.add(Number(m[1]));
    return { intranet, celta: celta.filter((o) => !comDesfecho.has(o.orcamento) && !importados.has(o.orcamento)) };
  }

  /**
   * Itens de um orçamento do Celta prontos para entrar no orçamento da
   * intranet: cada produto avaliado na régua para a TABELA DO CLIENTE de hoje,
   * com a quantidade do Celta e o desconto que o unitário praticado lá
   * representa sobre a tabela de hoje (nunca negativo — se o Celta cobrou
   * acima da tabela, entra sem desconto; acima da tabela COM desconto, entra como
   * preço base com o % sobre ele). Item que não existe mais ou está
   * inativo vem em `ignorados`, com o motivo.
   */
  async celtaItens(orcamento: number, tabelaPreco: string | null, cli?: number) {
    const cab = await this.erp.orcamentoCelta(orcamento);
    if (!cab) throw new NotFoundException(`Orçamento ${orcamento} não encontrado no Celta.`);
    const itens = await this.erp.itensOrcamentoCelta(orcamento);
    const cliente = cli ?? cab.cli_codigo;
    const tabela = tabelaPreco ?? (await this.erp.clientePorCodigo(cliente))?.TABELA_PRECO ?? null;
    const produtos = itens.length ? await this.produtosPorCodigo(itens.map((i) => i.pro_codigo), tabela, cliente) : [];
    const porCodigo = new Map(produtos.map((p) => [p.pro_codigo, p]));
    const prontos: Array<{ produto: ProdutoOrcamento; quantidade: number; desc_pct: number; unitario_celta: number; preco_base?: number; desc_base_pct?: number }> = [];
    const ignorados: Array<{ pro_codigo: number; descricao: string; motivo: string }> = [];
    for (const i of itens) {
      const p = porCodigo.get(i.pro_codigo);
      if (!p) { ignorados.push({ pro_codigo: i.pro_codigo, descricao: i.descricao, motivo: 'produto não encontrado' }); continue; }
      if (p.inativo) { ignorados.push({ pro_codigo: i.pro_codigo, descricao: i.descricao, motivo: 'produto inativo' }); continue; }
      const desc = p.preco_tabela > 0 && i.unitario > 0 && i.unitario < p.preco_tabela ? Math.round((1 - i.unitario / p.preco_tabela) * 10000) / 10000 : 0;
      // Celta com unitário acima da tabela de hoje E desconto: é o preço base com o % sobre ele
      // (o que a intranet manda ao Celta); o líquido sai do total do item
      const liquido = i.quantidade > 0 ? round2(i.total / i.quantidade) : 0;
      const base = !p.promocao && p.preco_tabela > 0 && i.unitario > p.preco_tabela + 0.005 && liquido > 0 && liquido < i.unitario - 0.005
        ? { preco_base: i.unitario, desc_base_pct: descSobre(i.unitario, liquido) }
        : {};
      prontos.push({ produto: p, quantidade: Math.max(1, i.quantidade), desc_pct: p.promocao ? 0 : desc, unitario_celta: i.unitario, ...base });
    }
    return { orcamento: cab, cli_codigo: cliente, tabela_preco: tabela, itens: prontos, ignorados };
  }

  imagensDoProduto(codigo: number) {
    return this.erp.imagensDoProduto(codigo);
  }

  imagem(id: number) {
    return this.erp.imagem(id);
  }

  async produtosPorCodigo(codigos: number[], tabelaPreco: string | null, cli?: number, portal?: PromosPortal) {
    const r = await this.erp.produtosPorCodigo(codigos);
    return this.enriquecer(r, tabelaPreco, cli, portal);
  }

  /**
   * Pesquisa "só itens em oferta": produtos dos itens APROVADO avaliados para a tabela do
   * cliente, só os que de fato levaram o preço da oferta (vigente, com saldo e limite).
   * Fonte da promoção no Celta ou tabela fora do atacado → lista vazia.
   */
  async produtosEmOferta(tabelaPreco: string | null, cli?: number) {
    if (!ehTabelaAtacado(tabelaPreco) || !(await this.ofertas.fonteIntranet())) return [];
    // ponytail: devolve tudo sem paginar — paginar se as ofertas vigentes passarem de algumas centenas
    const codigos = [...new Set((await this.ofertas.aprovados()).map((i) => i.pro_codigo))];
    if (!codigos.length) return [];
    return (await this.produtosPorCodigo(codigos, tabelaPreco, cli)).filter((p) => p.promocao?.oferta_item_id != null);
  }

  /** Promoções do portal B2B do orçamento (vazio para orçamento que não veio do portal). */
  async promosPortalDe(orcamentoId: string | null | undefined): Promise<PromosPortal> {
    if (!orcamentoId) return new Map();
    const rows = await this.db.promosPortal(orcamentoId).catch((e) => {
      this.logger.warn(`Promoções do portal do orçamento ${orcamentoId} indisponíveis: ${(e as Error).message}`);
      return [];
    });
    const portal: PromosPortal = new Map();
    for (const r of rows) portal.set(r.pro_codigo, { preco: r.preco, fim: r.fim, descricao: r.descricao });
    return portal;
  }

  /** Equivalentes (mesmo grupo de similares) — com saldo primeiro. */
  async equivalentes(codigo: number, tabelaPreco: string | null, cli?: number) {
    const codigos = await this.db.equivalentes(codigo);
    if (!codigos.length) return [];
    const lista = await this.produtosPorCodigo(codigos, tabelaPreco, cli);
    return lista
      .filter((p) => !p.inativo)
      .sort((a, b) => b.estoque_disponivel - a.estoque_disponivel || a.preco_tabela - b.preco_tabela);
  }

  /**
   * Vendem juntos — só o que tem saldo hoje (sugestão que não pode ser atendida
   * atrapalha). Dois níveis, do mais específico ao mais amplo:
   *   1. pares do PRÓPRIO produto (>= 3 notas juntos em 12 meses);
   *   2. pares do SUBGRUPO do produto — o que sai junto com qualquer item dele
   *      (cola e arame de remoção com para-brisa). No atacado a maioria dos
   *      produtos sai em poucas notas e não forma par próprio; sem este nível a
   *      seção ficava vazia para quase todo item.
   */
  async relacionados(codigo: number, tabelaPreco: string | null, cli?: number) {
    const [base] = await this.produtosPorCodigo([codigo], tabelaPreco, cli);
    const [paresProduto, paresSubgrupo] = await Promise.all([
      this.db.relacionados(codigo, 12),
      base?.subgrp_codigo != null ? this.db.relacionadosSubgrupo(base.subgrp_codigo, 15) : Promise.resolve([]),
    ]);
    const jaTem = new Set(paresProduto.map((p) => p.pro_codigo));
    const candidatos = [
      ...paresProduto.map((p) => ({ ...p, origem: 'produto' as const })),
      ...paresSubgrupo.filter((p) => p.pro_codigo !== codigo && !jaTem.has(p.pro_codigo)).map((p) => ({ ...p, origem: 'subgrupo' as const })),
    ];
    if (!candidatos.length) return [];
    const lista = await this.produtosPorCodigo(candidatos.map((p) => p.pro_codigo), tabelaPreco, cli);
    const porCodigo = new Map(lista.map((p) => [p.pro_codigo, p]));
    return candidatos
      .map((par) => {
        const p = porCodigo.get(par.pro_codigo);
        return p
          ? { ...p, juntos: par.juntos, base: par.base, suporte_pct: par.suporte_pct, origem: par.origem, subgrupo_base: base?.subgrupo ?? null }
          : null;
      })
      .filter((p): p is NonNullable<typeof p> => !!p && !p.inativo && p.estoque_disponivel > 0)
      .slice(0, 8);
  }

  /**
   * Sugestões PARA ESTE CLIENTE (analytics-atacado-service): reposição vencendo, item
   * que ele parou de comprar, item orçado e não comprado, o que clientes de mix parecido
   * compram. O analytics diz O QUE e POR QUÊ; preço, promoção e saldo são daqui. Item
   * sem saldo é trocado pelo equivalente com saldo (o cliente troca de marca, não de
   * peça); sem equivalente, sai — sugestão que não pode ser atendida atrapalha.
   * Analytics fora = lista vazia, e a tela fica só com o "vendem juntos".
   */
  async sugestoesCliente(cli: number, tabelaPreco: string | null, naGrade: number[]) {
    const excluir = naGrade.filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
    const sugestoes = await analyticsAtacadoGet<
      { pro_codigo: number; chave_item: string; tipo: string; motivo: string; score: number }[]
    >(`/clientes/${cli}/sugestoes?limite=15&excluir=${excluir.join(',')}`);
    if (!sugestoes?.length) return [];

    const lista = await this.produtosPorCodigo(sugestoes.map((s) => s.pro_codigo), tabelaPreco, cli);
    const porCodigo = new Map(lista.map((p) => [p.pro_codigo, p]));
    const naTela = new Set(excluir);
    const out: Array<(typeof lista)[number] & { tipo: string; motivo: string; score: number; pro_codigo_sugerido: number }> = [];
    for (const s of sugestoes) {
      let p = porCodigo.get(s.pro_codigo);
      if (!p || p.inativo || p.estoque_disponivel <= 0) {
        const eq = await this.equivalentes(s.pro_codigo, tabelaPreco, cli).catch(() => [] as typeof lista);
        p = eq.find((e) => e.estoque_disponivel > 0 && !naTela.has(e.pro_codigo));
      }
      if (!p || naTela.has(p.pro_codigo)) continue;
      naTela.add(p.pro_codigo);
      out.push({ ...p, tipo: s.tipo, motivo: s.motivo, score: s.score, pro_codigo_sugerido: s.pro_codigo });
      if (out.length >= 8) break;
    }
    return out;
  }

  async produto(codigo: number, tabelaPreco: string | null, cli?: number, orcamentoId?: string) {
    const portal = await this.promosPortalDe(orcamentoId);
    const [lista, equivalentes, relacionados] = await Promise.all([
      this.produtosPorCodigo([codigo], tabelaPreco, cli, portal),
      this.equivalentes(codigo, tabelaPreco, cli),
      this.relacionados(codigo, tabelaPreco, cli).catch(() => []),
    ]);
    if (!lista.length) throw new NotFoundException(`Produto ${codigo} não encontrado na empresa 3.`);
    return { produto: lista[0], equivalentes, relacionados };
  }

  /** Apuração dos pares "vendem juntos" (cron semanal ou botão). */
  async recalcularRelacionados(meses = 12) {
    const inicio = Date.now();
    const [pares, paresSub] = await Promise.all([this.bi.paresVendemJuntos(meses, 3), this.bi.paresSubgrupoVendemJuntos(meses, 5)]);
    // Guarda só os 12 mais fortes de cada produto: a tela mostra 8 e o resto é ruído.
    const porProduto = new Map<number, typeof pares>();
    for (const p of pares) {
      const l = porProduto.get(p.pro_codigo) ?? [];
      l.push(p);
      porProduto.set(p.pro_codigo, l);
    }
    const linhas: Array<{ pro_codigo: number; pro_relacionado: number; juntos: number; base: number; suporte_pct: number }> = [];
    for (const [, l] of porProduto) {
      l.sort((a, b) => b.juntos - a.juntos);
      for (const p of l.slice(0, 12)) {
        linhas.push({ ...p, suporte_pct: p.base > 0 ? Math.round((p.juntos / p.base) * 10000) / 10000 : 0 });
      }
    }
    const gravados = await this.db.gravarRelacionados(linhas);

    // Subgrupo: os 15 mais fortes de cada um (a tela completa até 8 com eles).
    const porSubgrupo = new Map<number, typeof paresSub>();
    for (const p of paresSub) {
      const l = porSubgrupo.get(p.subgrp_codigo) ?? [];
      l.push(p);
      porSubgrupo.set(p.subgrp_codigo, l);
    }
    const linhasSub: Array<{ subgrp_codigo: number; pro_relacionado: number; juntos: number; base: number; suporte_pct: number }> = [];
    for (const [, l] of porSubgrupo) {
      l.sort((a, b) => b.juntos - a.juntos);
      for (const p of l.slice(0, 15)) {
        linhasSub.push({ ...p, suporte_pct: p.base > 0 ? Math.round((p.juntos / p.base) * 10000) / 10000 : 0 });
      }
    }
    const gravados_subgrupo = await this.db.gravarRelacionadosSubgrupo(linhasSub);
    return { meses, pares_apurados: pares.length, produtos: porProduto.size, gravados, subgrupos: porSubgrupo.size, gravados_subgrupo, ms: Date.now() - inicio };
  }

  /* ----------------------------------------------------------- orçamento */

  /**
   * `comNf = false` pula o casamento com as NFs (segundos por vendedor sem cache): a tela
   * mostra a página na hora e pede de novo com a bolsa das NFs; `bolsa_nf` sai ausente.
   */
  async listar(f: FiltroListaOrcamento, comNf = true) {
    const t = cronometro(this.parametros().log_lento_ms);
    const r = await t.etapa('postgres', this.db.listar(f));
    const itens = await t.etapa('bolsa', this.comBolsa(await t.etapa('vendedores', this.comRepNome(r.itens)), comNf));
    t.fim(`lista (bolsaNf=${comNf ? 1 : 0})`, (m) => this.logger.warn(m));
    return { ...r, itens };
  }

  async obter(id: string) {
    const o = await this.db.obter(id);
    if (!o) throw new NotFoundException('Orçamento não encontrado.');
    return (await this.comRepNome([o]))[0];
  }

  /** GET /orcamento/:id: o orçamento com a bolsa do fechamento e a gerada nas NFs (só FECHADO). */
  async obterComBolsa(id: string) {
    return (await this.comBolsa([await this.obter(id)]))[0];
  }

  /** GET /orcamento/:id/itens: prévia dos itens, só Postgres (sem ERP nem BI). */
  async itens(id: string) {
    const r = await this.db.itensPrevia(id);
    if (!r) throw new NotFoundException('Orçamento não encontrado.');
    return r;
  }

  /**
   * Bolsa dos FECHADOS: a do orçamento (gravada no desfecho; nos fechados antes da coluna,
   * calculada agora com o piso de hoje → `bolsa_aprox`) e a gerada nas NFs casadas
   * (`bolsa_nf`, null = nenhuma NF casada, fora do horizonte ou BI indisponível). Falha aqui
   * nunca derruba a lista: os campos saem nulos.
   */
  private async comBolsa<T extends { id: string; status: string; rep_codigo: number | null; piso_bolsa: number | null; bolsa_orcamento: number | null; desfecho_em?: Date | null }>(rows: T[], comNf = true) {
    const vazio = (o: T) => ({ ...o, bolsa_aprox: false, bolsa_nf: null as number | null });
    const fechados = rows.filter((o) => o.status === 'FECHADO');
    if (!fechados.length) return rows.map(vazio);
    try {
      const [{ piso }, codigos] = await Promise.all([this.pisoVigente(mesComissional()), this.servicosDoErp()]);
      const servicos = new Set(codigos);
      const { teto } = this.tetoVigente();
      const semValor = fechados.filter((o) => o.bolsa_orcamento == null).map((o) => o.id);
      const reps = comNf ? [...new Set(fechados.map((o) => o.rep_codigo).filter((r): r is number => r != null))] : [];
      const [itens, porRep] = await Promise.all([
        semValor.length ? this.db.itensParaBolsa(semValor) : Promise.resolve(new Map<string, never>()),
        Promise.all(reps.map((rep) => this.bolsaNfDoRep(rep, piso, servicos).catch((e) => {
          this.logger.warn(`Bolsa nas NFs indisponível (rep ${rep}): ${(e as Error).message}`);
          return new Map<string, number>();
        }))),
      ]);
      const bolsaNf = new Map(porRep.flatMap((m) => [...m]));
      return rows.map((o) => {
        if (o.status !== 'FECHADO') return vazio(o);
        const x = o.bolsa_orcamento == null ? itens.get(o.id) : undefined;
        // teto por linha só no orçamento fechado a partir da vigência
        const aprox = x ? bolsaDoOrcamento(x.itens, x.ajustes, piso, servicos, corteNaData(teto, o.desfecho_em ? diaCuiaba(new Date(o.desfecho_em)) : null), teto.pct) : null;
        return {
          ...o,
          bolsa_orcamento: o.bolsa_orcamento ?? aprox,
          piso_bolsa: o.piso_bolsa ?? (aprox != null ? piso : null),
          bolsa_aprox: aprox != null,
          bolsa_nf: comNf ? bolsaNf.get(o.id) ?? null : undefined,
        };
      });
    } catch (e) {
      this.logger.warn(`Bolsa dos orçamentos fechados indisponível: ${(e as Error).message}`);
      return rows.map(vazio);
    }
  }

  /** Nome dos representantes no ERP por código; ERP fora = mapa vazio (só loga). */
  async nomesDosVendedores() {
    try {
      return await this.erp.representantes();
    } catch (e) {
      this.logger.warn(`nome dos representantes indisponível: ${(e as Error).message}`);
      return new Map<number, string>();
    }
  }

  /** Nº impresso e chave das NFs de saída (empresa 3) no ERP; ERP fora = mapa vazio (só loga). */
  numerosNf(nfs: number[]) {
    return this.erp.numerosNfSaida(nfs).catch((e) => {
      this.logger.warn(`Nº e chave das NFs indisponíveis no ERP: ${(e as Error).message}`);
      return new Map<number, { nota_fiscal: number | null; chave_nfe: string | null }>();
    });
  }

  /**
   * Orçamento gravado sem o nome do vendedor (a tela só manda o código) sai com
   * o nome resolvido no ERP na leitura; o registro não é alterado.
   */
  private async comRepNome<T extends { rep_codigo: number | null; rep_nome: string | null }>(rows: T[]): Promise<T[]> {
    if (!rows.some((o) => !o.rep_nome && o.rep_codigo != null)) return rows;
    const reps = await this.nomesDosVendedores();
    return rows.map((o) => (!o.rep_nome && o.rep_codigo != null ? { ...o, rep_nome: reps.get(o.rep_codigo) ?? null } : o));
  }

  /**
   * Monta os itens com dados AO VIVO: preço de tabela, custo e saldo vêm do ERP
   * na hora de salvar — o que a tela mostrou pode ter mudado. O preço negociado
   * é do vendedor; o resto é fotografia.
   */
  private async montarItens(itens: ItemOrcamentoDto[], cliente: ClienteErp, presencial = false, meiaNota = false, portal?: PromosPortal) {
    if (!itens.length) throw new BadRequestException('Orçamento sem itens.');
    const tabelaPreco = cliente.TABELA_PRECO, cli = cliente.CLI_CODIGO;
    const produtos = await this.produtosPorCodigo(itens.map((i) => i.pro_codigo), tabelaPreco, cli, portal);
    const porCodigo = new Map(produtos.map((p) => [p.pro_codigo, p]));
    const erros: string[] = [];
    const linhas: Prisma.ven_orcamento_itemUncheckedCreateInput[] = [];
    // Insumos da alçada de cada linha; a decisão fica para depois de conhecer a bolsa (aplicarAlcada).
    const alcadas: Array<{ preco: number; tabela: number; minimo_qtd: number; minimo_cheio: number; piso_bolsa: number; desc_max_qtd: number; desc_max_cheio: number }> = [];
    let subtotal = 0, subtotalCliente = 0, total = 0, custoOrc = 0, semCusto = 0, servicos = 0;
    // linhas em promoção (preço fechado da campanha): a bolsa absorve só metade da falta contra o piso
    const promos: Array<{ preco: number; custo: number | null; qtd: number }> = [];
    // mercadoria do orçamento para o teto da bolsa por linha (o piso só se conhece na bolsa)
    const itensTeto: Array<{ quantidade: number; total: number; custo_ref: number | null; preco_tabela: number }> = [];
    // Preço progressivo: a quantidade do item de oferta é a soma das linhas que ficam nela
    // (a que o vendedor pediu fora não conta) e o preço de cada linha é o do nível alcançado.
    const pedidoFora = (i: ItemOrcamentoDto, p?: ProdutoOrcamento) => !!i.fora_promocao && !!p?.promocao && !!p.sem_promocao;
    const condicoes = resolverCondicoes(
      itens.map((i) => {
        const p = porCodigo.get(i.pro_codigo);
        return { pro_codigo: i.pro_codigo, quantidade: Number(i.quantidade), oferta_item_id: !pedidoFora(i, p) ? (p?.promocao?.oferta_item_id ?? null) : null };
      }),
      produtos.flatMap((p) =>
        p.promocao?.oferta_item_id
          ? [{ item_id: p.promocao.oferta_item_id, preco: p.preco_tabela, qtd_minima: p.promocao.qtd_minima ?? 1, niveis: p.promocao.niveis ?? [], par: p.promocao.par ?? null }]
          : [],
      ),
    );

    itens.forEach((i, idx) => {
      const p = porCodigo.get(i.pro_codigo);
      if (!p) { erros.push(`Item ${idx + 1}: produto ${i.pro_codigo} não existe na empresa 3.`); return; }
      const qtd = Number(i.quantidade);
      // Vender FORA da promoção/liquidação: tabela normal do cliente e régua
      // padrão na linha (desconto, alçada e bolsa como em qualquer item). Fora também
      // quando a quantidade do item fica abaixo do primeiro nível da oferta.
      const pedido = pedidoFora(i, p);
      const nivel = !pedido && p.promocao?.oferta_item_id ? condicoes.get(p.promocao.oferta_item_id)?.preco : undefined;
      const fora = pedido || (nivel === null && !!p.sem_promocao);
      const tabela = fora ? p.sem_promocao!.preco_tabela : (nivel ?? p.preco_tabela);
      const av = fora ? p.sem_promocao!.avaliacao : nivel != null ? avaliacaoFechada(p.avaliacao, nivel, p.avaliacao.motivo) : p.avaliacao;
      // O preço nasce da tabela do cliente menos o desconto. `preco_unit` vale por
      // cima quando o vendedor fechou o unitário ou o TOTAL da linha: um unitário exato
      // em centavos. Abaixo da tabela é desconto (a régua e a bolsa avaliam esse preço);
      // acima é acréscimo — desconto zero e a diferença gravada em `acrescimo`.
      const descPedido = Math.min(1, Math.max(0, Number(i.desc_pct ?? 0)));
      // compra de oportunidade: a bolsa (e só ela) vê o custo com a reserva da empresa
      const custoBolsa = p.custo_bolsa ?? p.custo;
      const unitFechado = Number(i.preco_unit ?? 0);
      // Preço base acima da tabela (preco-base.ts): o cliente vê "base com d%". Só fora da
      // promoção; base que não passa da tabela não é base — é a tabela com desconto.
      const emPromocao = !fora && !!p.promocao;
      const basePedida = tabela > 0 && !emPromocao ? round2(Number(i.preco_base ?? 0)) : 0;
      const comBase = basePedida > tabela + 0.005;
      const descBasePedido = Math.min(1, Math.max(0, Number(i.desc_base_pct ?? 0)));
      let preco =
        tabela > 0
          ? unitFechado > 0
            ? round2(unitFechado)
            : comBase
              ? round2(basePedida * (1 - descBasePedido))
              : round2(tabela * (1 - descPedido))
          : round2(unitFechado);
      if (!(preco > 0)) {
        erros.push(`Item ${idx + 1} (${p.descricao}): sem preço de tabela — informe o preço.`);
        return;
      }
      if (p.custo != null && preco < p.custo) {
        erros.push(`Item ${idx + 1} (${p.descricao}): preço ${preco.toFixed(2)} abaixo do custo — não permitido.`);
        return;
      }
      const descPct = tabela > 0 ? Math.max(0, Math.round((1 - preco / tabela) * 10000) / 10000) : 0;
      // unitário cobrado acima da base: a base sobe junto (sem desconto); o % digitado vale
      // enquanto leva ao preço gravado — senão (total da linha digitado) sai do próprio preço
      const base = comBase ? Math.max(basePedida, preco) : 0;
      const descBase = !comBase ? null : round2(base * (1 - descBasePedido)) === preco ? descBasePedido : descSobre(base, preco);
      // Dois limites por linha: o desta quantidade (escala por volume) e o máximo
      // inteiro da faixa. Qual vale depende da bolsa — decidido em aplicarAlcada().
      const escala = av.escala_volume;
      const degrau = [...escala].reverse().find((d) => qtd >= d.qtd_min) ?? escala[0];
      const cheio = escala[escala.length - 1];
      const minimo = degrau?.preco_minimo ?? av.preco_minimo;
      const descMaxQtd = degrau?.desc_max_efetivo_pct ?? av.desc_max_efetivo_pct;
      alcadas.push({
        preco,
        tabela,
        minimo_qtd: minimo,
        minimo_cheio: cheio?.preco_minimo ?? av.preco_minimo,
        piso_bolsa: av.preco_piso_bolsa ?? 0,
        desc_max_qtd: descMaxQtd,
        desc_max_cheio: cheio?.desc_max_efetivo_pct ?? av.desc_max_efetivo_pct,
      });
      const linhaTotal = round2(preco * qtd);
      // serviço não conta para a bolsa (nem como neutro): a bolsa é de mercadoria
      // liquidação/campanha da intranet (não vendida fora) também fica fora da bolsa, como o serviço
      const semBolsa = !fora && !!p.promocao?.oferta_item_id && foraDaBolsa(p.promocao.tipo);
      if (p.servico || semBolsa) servicos += linhaTotal; // fora da bolsa (nem como neutro): a bolsa é de mercadoria
      else if (custoBolsa != null && custoBolsa > 0) custoOrc += custoBolsa * qtd;
      else semCusto += linhaTotal;
      if (!fora && p.promocao && !semBolsa) promos.push({ preco, custo: custoBolsa, qtd });
      // mesma tabela gravada no item (preco_tabela), para a bolsa do fechamento dar a mesma conta
      if (!p.servico && !semBolsa) itensTeto.push({ quantidade: qtd, total: linhaTotal, custo_ref: custoBolsa, preco_tabela: tabela > 0 ? tabela : preco });
      // linha com acréscimo entra no subtotal pelo próprio preço: o acréscimo não abate o desconto das outras
      subtotal += round2(Math.max(tabela, preco) * qtd);
      // o que o cliente vê: a base quando ela existe (o desconto sobre ela aparece como desconto)
      subtotalCliente += round2((comBase ? base : Math.max(tabela, preco)) * qtd);
      total += linhaTotal;
      linhas.push({
        orcamento_id: '',
        item: idx + 1,
        pro_codigo: p.pro_codigo,
        descricao: p.descricao,
        referencia: p.referencia,
        unidade: p.unidade,
        quantidade: qtd,
        preco_tabela: tabela > 0 ? tabela : preco,
        tabela_coluna: fora ? p.sem_promocao!.tabela_coluna : p.tabela_coluna,
        preco_unit: preco,
        desc_pct: descPct,
        total: linhaTotal,
        // R$ cobrados acima da tabela na linha inteira; só no banco (relatório), nenhuma tela mostra
        acrescimo: tabela > 0 && preco > tabela ? round2((preco - tabela) * qtd) : 0,
        preco_base: comBase ? base : null,
        desc_base_pct: descBase,
        custo_ref: custoBolsa,
        classe: av.classe,
        mix: av.mix,
        faixa: av.faixa,
        markup_regua: av.markup_regua,
        desc_max_pct: descMaxQtd,
        preco_minimo: minimo,
        acima_alcada: false, // fechado em aplicarAlcada()
        estoque_disponivel: p.estoque_disponivel,
        substituto_de: i.substituto_de ?? null,
        observacao: i.observacao ?? null,
        promocao_codigo: fora ? null : (p.promocao?.codigo ?? null),
        promocao_fim: !fora && p.promocao ? new Date(`${p.promocao.data_final}T00:00:00`) : null,
        // oferta da intranet (ven_oferta_item): nula quando vendida fora
        oferta_item_id: !fora && p.promocao?.oferta_item_id ? p.promocao.oferta_item_id : null,
        oferta_tipo: !fora && p.promocao?.oferta_item_id ? (p.promocao.tipo ?? null) : null,
        // parte sem saldo que o cliente aceitou receber depois (decidida ao concluir)
        qtd_encomenda: Math.min(qtd, Math.max(0, Number(i.qtd_encomenda ?? 0))),
        // só o pedido do vendedor: fora por quantidade volta à oferta sozinha quando ela sobe
        fora_promocao: pedido,
        pedir_ajuste: !!i.pedir_ajuste,
        icms_st: 0,
        difal: 0,
        difal_pct: null,
      });
    });
    // limite da oferta: a soma das linhas do mesmo item não passa do que resta
    const daOferta = produtos.filter((p) => p.promocao?.oferta_item_id);
    const restamPorItem = new Map(daOferta.map((p) => [p.promocao!.oferta_item_id!, p.promocao!.restam ?? null]));
    const linhasOferta = linhas.map((l) => ({ item: Number(l.item), descricao: l.descricao ?? null, quantidade: Number(l.quantidade), oferta_item_id: l.oferta_item_id ?? null }));
    erros.push(...excedeLimite(linhasOferta, restamPorItem));
    // máximo por cliente: a soma das linhas do item não passa do que resta para o cliente
    const teto = new Map(daOferta.map((p) => [p.promocao!.oferta_item_id!, p.promocao!.limite_cliente ?? null]));
    erros.push(...excedeLimite(linhasOferta, new Map(daOferta.map((p) => [p.promocao!.oferta_item_id!, p.promocao!.restam_cliente ?? null])), msgTeto(teto)));
    // agarradinho: a soma das linhas do item não passa do que o par libera
    const pares = new Map(daOferta.flatMap((p) => (p.promocao!.par ? [[p.promocao!.oferta_item_id!, p.promocao!.par] as const] : [])));
    const liberadoPorItem = new Map([...condicoes].map(([k, c]) => [k, c.liberado]));
    erros.push(...excedeLimite(linhasOferta, liberadoPorItem, msgPar(pares)));
    if (erros.length) throw new BadRequestException(erros);
    subtotal = round2(subtotal); subtotalCliente = round2(subtotalCliente); total = round2(total);
    const desconto = round2(subtotal - total);
    // imposto da venda para fora do estado, por linha (serviço fica fora do ICMS)
    const trib = await this.tributar(
      linhas.map((l) => ({ pro_codigo: Number(l.pro_codigo), total: Number(l.total), servico: !!porCodigo.get(Number(l.pro_codigo))?.servico })),
      cliente,
      presencial,
      meiaNota,
    );
    linhas.forEach((l, i) => { l.icms_st = trib.itens[i].icms_st; l.difal = trib.itens[i].difal; l.difal_pct = trib.itens[i].difal_pct; });
    return {
      linhas,
      subtotal,
      total,
      desconto_total: desconto,
      desc_pct: subtotal > 0 ? Math.round((desconto / subtotal) * 10000) / 10000 : 0,
      subtotal_cliente: subtotalCliente,
      desconto_cliente: round2(subtotalCliente - total),
      alcadas,
      custo: round2(custoOrc),
      sem_custo: round2(semCusto),
      servicos: round2(servicos),
      promos,
      itens_teto: itensTeto,
      produtos,
      tributacao: trib.resumo,
      icms_st: trib.icms_st,
      difal: trib.difal,
      sem_aliquota: trib.sem_aliquota,
    };
  }

  /**
   * ICMS da venda para fora do estado, linha a linha, como a nota vai sair:
   * ST (contribuinte) ou DIFAL (não contribuinte/isento, venda não presencial), os
   * dois somados ao total ao cliente — o DIFAL vai como despesa acessória, por acordo
   * com os clientes do atacado. MVA, alíquotas e percentual do DIFAL por produto
   * vêm do Celta na hora; produto sem alíquota de DIFAL cadastrada fica com zero e
   * `difal_pct` nulo — a lista `sem_aliquota` é o aviso para o fiscal cadastrar.
   */
  private async tributar(itens: Array<{ pro_codigo: number; total: number; servico: boolean }>, cliente: { UF: string | null; INDICADOR_IE_DESTINATARIO: number | null }, presencial: boolean, meiaNota = false) {
    const resumo = this.resumoTributacao(cliente, presencial);
    // meia nota: metade do valor sai em serviço, então o imposto é estimado sobre a outra metade
    const baseDe = (i: { total: number }) => (meiaNota ? round2(i.total / 2) : i.total);
    const zero = itens.map(() => ({ icms_st: 0, difal: 0, difal_pct: null as number | null }));
    const base = { resumo, itens: zero, icms_st: 0, difal: 0, sem_aliquota: [] as number[] };
    if (resumo.regime === 'ST') {
      const st: ParametrosSt | null = await this.erp.situacaoTributariaSt(this.parametros().st_situacao);
      if (!st) throw new BadRequestException(`Situação tributária ${this.parametros().st_situacao} do ICMS-ST não encontrada (ou inativa) no Celta.`);
      const linhas = itens.map((i) => ({ icms_st: i.servico ? 0 : calcularSt(baseDe(i), st), difal: 0, difal_pct: null }));
      return { ...base, itens: linhas, icms_st: round2(linhas.reduce((s, l) => s + l.icms_st, 0)) };
    }
    if (resumo.regime === 'DIFAL') {
      const aliq = await this.erp.aliquotasDifal(itens.filter((i) => !i.servico).map((i) => i.pro_codigo), resumo.uf as string);
      const semAliquota: number[] = [];
      const linhas = itens.map((i) => {
        if (i.servico) return { icms_st: 0, difal: 0, difal_pct: null };
        const a = aliq.get(i.pro_codigo);
        if (a == null) { semAliquota.push(i.pro_codigo); return { icms_st: 0, difal: 0, difal_pct: null }; }
        return { icms_st: 0, difal: calcularDifal(baseDe(i), a), difal_pct: a };
      });
      return { ...base, itens: linhas, difal: round2(linhas.reduce((s, l) => s + l.difal, 0)), sem_aliquota: [...new Set(semAliquota)] };
    }
    return base;
  }

  /** Prévia para a tela: o mesmo cálculo de `montarItens`, sem régua, sem bolsa e sem gravar. */
  async tributacaoPrevia(dto: TributacaoDto) {
    const cliente = await this.erp.clientePorCodigo(dto.cli_codigo);
    if (!cliente) throw new NotFoundException(`Cliente ${dto.cli_codigo} não encontrado no ERP.`);
    const t = await this.tributar(dto.itens.map((i) => ({ pro_codigo: i.pro_codigo, total: Number(i.total), servico: !!i.servico })), cliente, !!dto.presencial, !!dto.meia_nota);
    return {
      ...t.resumo,
      icms_st: t.icms_st,
      difal: t.difal,
      sem_aliquota: t.sem_aliquota,
      itens: dto.itens.map((i, k) => ({ pro_codigo: i.pro_codigo, ...t.itens[k] })),
    };
  }

  /**
   * Validade da proposta: SEMPRE hoje + ORCAMENTO_VALIDADE_DIAS (7). Com item em
   * promoção, encolhe para a DATA_FINAL da promoção mais próxima de vencer
   * entre os itens do orçamento — o preço prometido não existe depois dela.
   * Nada vem da tela.
   */
  private validade(linhas: Prisma.ven_orcamento_itemUncheckedCreateInput[]) {
    const d = new Date(`${hojeYmd()}T00:00:00`);
    d.setDate(d.getDate() + this.parametros().validade_dias);
    let v = d;
    for (const l of linhas) {
      const fim = l.promocao_fim instanceof Date ? l.promocao_fim : l.promocao_fim ? new Date(l.promocao_fim as string) : null;
      if (fim && fim.getTime() >= new Date(`${hojeYmd()}T00:00:00`).getTime() && fim.getTime() < v.getTime()) v = fim;
    }
    return v;
  }

  /**
   * Fotografia da bolsa ao salvar: % de desconto do mês antes/depois (colunas
   * bolsa_pct_*) e o saldo depois deste orçamento — quem decide a alçada.
   */
  private async bolsaSnapshot(rep: number, m: { subtotal: number; total: number; desconto_total: number; custo: number; sem_custo: number; servicos?: number; promos?: Array<{ preco: number; custo: number | null; qtd: number }>; ajuste?: number; itens_teto?: Array<{ quantidade: number; total: number; custo_ref: number | null; preco_tabela: number }> }) {
    try {
      // `ajuste` = o que a empresa assume pelo ajuste da bolsa negativa já gravado: entra na compensação
      // do orçamento, como na tela — sem ele a alçada recalculada derrubaria uma aprovação dada pelo ajuste
      const b = await this.bolsa(rep, { receita: m.total - (m.servicos ?? 0), desconto: m.desconto_total, custo: m.custo, sem_custo: m.sem_custo, promos: m.promos, ajuste: m.ajuste, itens_teto: m.itens_teto });
      const brutoDepois = b.bolsa.bruto_mtd + m.subtotal;
      return {
        antes: b.bolsa.pct_desconto,
        depois: brutoDepois > 0 ? Math.round(((b.bolsa.desconto_mtd + m.desconto_total) / brutoDepois) * 10000) / 10000 : 0,
        saldo_apos: b.bolsa.saldo_apos as number | null,
        // o orçamento sozinho fecha ≥ 0 contra custo × piso: se compensa, o piso absoluto não vai ao gestor
        compensa: b.bolsa.orcamento >= -0.005,
        // bolsa do canal atacado com este orçamento: vendedor sem bolsa só dá desconto com o canal ≥ 0
        canal_apos: (b.canal?.saldo_apos ?? null) as number | null,
      };
    } catch (e) {
      this.logger.warn(`Bolsa indisponível ao salvar (rep ${rep}): ${(e as Error).message}`);
      return { antes: null, depois: null, saldo_apos: null, compensa: false, canal_apos: null };
    }
  }

  /**
   * Fecha a alçada de cada linha depois de conhecer a bolsa: com saldo (já com
   * este orçamento) ≥ 0 vale o máximo inteiro da faixa; sem saldo vale a escala
   * por quantidade. Grava na linha o limite que valeu (desc_max_pct / preco_minimo)
   * e devolve se o orçamento precisa do gestor (alguma linha abaixo do limite em
   * vigor ou do piso absoluto). Orçamento que se compensa sozinho (`compensa`) não
   * precisa: o que um item perde outro paga, e o resultado contra o piso é ≥ 0.
   * Linha com preço base acima da tabela e desconto sobre ela acima do limite em
   * vigor também vai ao gestor, com ou sem compensação.
   */
  private aplicarAlcada(
    m: { linhas: Prisma.ven_orcamento_itemUncheckedCreateInput[]; alcadas: Array<{ preco: number; tabela: number; minimo_qtd: number; minimo_cheio: number; piso_bolsa: number; desc_max_qtd: number; desc_max_cheio: number }> },
    saldoApos: number | null,
    compensa = false,
    canalApos: number | null = null,
  ) {
    let precisa = false;
    m.linhas.forEach((l, i) => {
      const e = m.alcadas[i];
      if (!e) return;
      const a = alcadaDoItem({ preco: e.preco, tabela: e.tabela, minimo_qtd: e.minimo_qtd, minimo_cheio: e.minimo_cheio, piso_bolsa: e.piso_bolsa, saldo_apos: saldoApos, compensa, canal_apos: canalApos });
      l.preco_minimo = a.minimo_vigente;
      l.desc_max_pct = a.bolsa_cobre ? e.desc_max_cheio : a.canal_negativo ? 0 : e.desc_max_qtd;
      // desconto sobre a base acima da tabela passou do máximo em vigor: o cliente veria um % que o
      // vendedor não dá sozinho — vai ao gestor, e a compensação do orçamento não libera
      l.acima_alcada = a.precisa_aprovacao || descBaseAcimaDoMaximo({ preco_base: Number(l.preco_base ?? 0), desc_base_pct: Number(l.desc_base_pct ?? 0), desc_max_pct: Number(l.desc_max_pct) });
      precisa = precisa || l.acima_alcada;
    });
    return precisa;
  }

  /**
   * `promosPortal`: promoções do portal B2B dos itens (o "assumir" de um pedido
   * do portal). Ficam gravadas com o orçamento e valem também nas edições.
   */
  async criar(dto: SalvarOrcamentoDto, opcoes: { promosPortal?: PromosPortal } = {}) {
    // Mesma trava da tela, garantida aqui: bloqueado no cadastro E com divergência
    // que a gerência não liberou. Os orçamentos existentes seguem editáveis.
    const trava = await this.db.travaDoRep(dto.rep_codigo);
    if (trava.travado) {
      throw new BadRequestException('Criação de orçamento bloqueada para este vendedor: há comparativo divergente com o Celta ainda não liberado pela gerência.');
    }
    const cliente = await this.erp.clientePorCodigo(dto.cli_codigo);
    if (!cliente) throw new BadRequestException(`Cliente ${dto.cli_codigo} não encontrado no ERP.`);
    const m = await this.montarItens(dto.itens, cliente, !!dto.presencial, !!dto.meia_nota, opcoes.promosPortal);
    const bolsa = await this.bolsaSnapshot(dto.rep_codigo, m);
    const pag = await this.pagamentoDe(dto);
    const criado = await this.db.criar(
      {
        cli_codigo: dto.cli_codigo,
        cli_nome: cliente.CLI_NOME,
        tabela_preco: cliente.TABELA_PRECO,
        rep_codigo: dto.rep_codigo,
        rep_nome: dto.rep_nome || (await this.erp.nomeRepresentante(dto.rep_codigo)),
        status: 'RASCUNHO',
        validade: this.validade(m.linhas),
        observacao: dto.observacao ?? null,
        ...pag,
        subtotal: m.subtotal,
        desconto_total: m.desconto_total,
        subtotal_cliente: m.subtotal_cliente,
        desconto_cliente: m.desconto_cliente,
        total: m.total,
        desc_pct: m.desc_pct,
        acima_alcada: this.aplicarAlcada(m, bolsa.saldo_apos, bolsa.compensa, bolsa.canal_apos),
        bolsa_pct_antes: bolsa.antes,
        bolsa_pct_depois: bolsa.depois,
        presencial: !!dto.presencial,
        meia_nota: !!dto.meia_nota,
        tributacao: m.tributacao.regime,
        icms_st: m.icms_st,
        difal: m.difal,
        usuario_id: dto.usuario_id ?? null,
        usuario_nome: dto.usuario_nome ?? null,
      },
      m.linhas,
    );
    // Gravada com o orçamento: é ela que mantém a promoção nas edições, no
    // conferir do editor e no PDF.
    const doPedido = new Set(dto.itens.map((i) => i.pro_codigo));
    const promos = [...(opcoes.promosPortal ?? new Map()).entries()].filter(([pro]) => doPedido.has(pro));
    if (promos.length) {
      await this.db.salvarPromosPortal(criado.id, promos.map(([pro_codigo, p]) => ({ pro_codigo, ...p })));
    }
    return criado;
  }

  async atualizar(id: string, dto: SalvarOrcamentoDto) {
    const atual = await this.obter(id);
    if (!STATUS_EDITAVEL.has(atual.status)) {
      throw new BadRequestException(`Orçamento ${atual.status} não pode ser alterado.`);
    }
    const cliente = await this.erp.clientePorCodigo(dto.cli_codigo);
    if (!cliente) throw new BadRequestException(`Cliente ${dto.cli_codigo} não encontrado no ERP.`);
    const m = await this.montarItens(dto.itens, cliente, !!dto.presencial, !!dto.meia_nota, await this.promosPortalDe(id));
    // Editar os ITENS de um orçamento já enviado o devolve ao rascunho e derruba a aprovação:
    // o que o cliente recebeu (e o que o gerente liberou) mudou. Salvar sem mexer em produto,
    // quantidade e preço — só pagamento ou observação, como no "Fechou" — mantém os dois.
    // A base acima da tabela COM desconto também é o que o cliente lê: mudar só ela muda o orçamento.
    // Base sem desconto é o próprio preço (o acréscimo de antes, lido como base, não muda nada).
    const baseChave = (l: { preco_unit?: unknown; preco_base?: unknown }) => (Number(l.preco_base ?? 0) > Number(l.preco_unit) + 0.005 ? Number(l.preco_base) : 0);
    const chave = (l: { pro_codigo?: unknown; quantidade?: unknown; preco_unit?: unknown; preco_base?: unknown }) =>
      `${Number(l.pro_codigo)}|${Number(l.quantidade)}|${Number(l.preco_unit).toFixed(2)}|${baseChave(l).toFixed(2)}`;
    const antes = (atual.itens ?? []).map(chave).sort().join(';');
    const depois = m.linhas.map(chave).sort().join(';');
    const mesmosItens = atual.cli_codigo === dto.cli_codigo && antes === depois;
    // ajustes da bolsa só sobrevivem com os mesmos itens — e só então contam na compensação
    const ajuste = mesmosItens ? (atual.ajustes_bolsa ?? []).reduce((acc, a) => acc + Number(a.assumido_unit) * Number(a.quantidade), 0) : 0;
    const bolsa = await this.bolsaSnapshot(dto.rep_codigo, { ...m, ajuste });
    const pag = await this.pagamentoDe(dto);
    const acimaAlcada = this.aplicarAlcada(m, bolsa.saldo_apos, bolsa.compensa, bolsa.canal_apos);
    // aprovação dada pelo ajuste da bolsa vale só dentro da alçada: passou dela, a gerência aprova
    const mantemAprovacao = mesmosItens && !(atual.aprovado_por_ajuste && acimaAlcada);
    // A alçada é recalculada a cada salvar com a bolsa DE AGORA: o orçamento que esperava o gestor
    // porque a bolsa não cobria pode caber na alçada horas depois (venda nova do mês). Com os mesmos
    // itens e nada mais a aprovar, sai da fila sozinho — é o que `enviar` faria, e é o que a tela
    // mostra ao vendedor; sem isso o WhatsApp dizia "aguardando o supervisor" por um status velho.
    const saiDaAprovacao = atual.status === 'APROVACAO' && mesmosItens && !acimaAlcada && ajustesPendentes(atual) === 0;
    if (atual.status === 'APROVACAO' && (!mesmosItens || saiDaAprovacao)) this.avisos.aprovacaoEncerrada(id);
    // ADIADO com itens trocados segue ADIADO; o que pede a gerência (alçada ou ajuste da bolsa) vai a
    // APROVAÇÃO como no enviar, e aprovado volta a ADIADO pelo retorno_em, que fica gravado.
    const adiadoVaiAprovar = atual.status === 'ADIADO' && !mesmosItens && (acimaAlcada || m.linhas.some((l) => l.pedir_ajuste));
    if (adiadoVaiAprovar) this.avisos.retornoEncerrado(id);
    const r = await this.db.atualizar(
      id,
      {
        cli_codigo: dto.cli_codigo,
        cli_nome: cliente.CLI_NOME,
        tabela_preco: cliente.TABELA_PRECO,
        rep_codigo: dto.rep_codigo,
        // Vendedor trocado na edição: o nome gravado antes não serve mais.
        rep_nome: dto.rep_nome || (atual.rep_codigo === dto.rep_codigo && atual.rep_nome) || (await this.erp.nomeRepresentante(dto.rep_codigo)),
        status: !mesmosItens ? (atual.status === 'ADIADO' ? (adiadoVaiAprovar ? 'APROVACAO' : 'ADIADO') : 'RASCUNHO') : saiDaAprovacao ? (atual.retorno_em ? 'ADIADO' : 'ENVIADO') : atual.status,
        validade: this.validade(m.linhas),
        observacao: dto.observacao ?? null,
        ...pag,
        subtotal: m.subtotal,
        desconto_total: m.desconto_total,
        subtotal_cliente: m.subtotal_cliente,
        desconto_cliente: m.desconto_cliente,
        total: m.total,
        desc_pct: m.desc_pct,
        acima_alcada: acimaAlcada,
        bolsa_pct_antes: bolsa.antes,
        bolsa_pct_depois: bolsa.depois,
        presencial: !!dto.presencial,
        meia_nota: !!dto.meia_nota,
        tributacao: m.tributacao.regime,
        icms_st: m.icms_st,
        difal: m.difal,
        aprovado_por: mantemAprovacao ? atual.aprovado_por : null,
        aprovado_em: mantemAprovacao ? atual.aprovado_em : null,
        aprovado_por_ajuste: mantemAprovacao ? atual.aprovado_por_ajuste : false,
        enviado_em: !mesmosItens ? null : saiDaAprovacao ? new Date() : atual.enviado_em,
      },
      m.linhas.map((l) => ({ ...l, orcamento_id: id })),
      // os ajustes da bolsa caem junto com a aprovação: a linha ajustada mudou
      !mesmosItens,
    );
    if (adiadoVaiAprovar) void this.avisos.orcamentoAprovacao(r);
    return r;
  }

  /** Enviar = fechar a proposta. Item abaixo do piso, ou bolsa estourada, manda para APROVAÇÃO. */
  async enviar(id: string, usuario?: { usuario_id?: string; usuario_nome?: string }) {
    const o = await this.obter(id);
    if (!['RASCUNHO', 'APROVACAO', 'ADIADO'].includes(o.status)) {
      throw new BadRequestException(`Orçamento ${o.status} não pode ser enviado.`);
    }
    if (!o.itens?.length) throw new BadRequestException('Orçamento sem itens.');
    // O Celta pede a condição; a forma é opcional (vai a sugerida pela condição ou o padrão do cliente).
    if (o.cp_codigo == null) throw new BadRequestException('Informe a condição de pagamento antes de enviar.');
    // Item sem saldo NÃO trava o envio: a proposta vai ao cliente com o aviso na linha
    // ("sem estoque" / "aguardando liberação"); a decisão de saldo é só no FECHOU (tela).
    // Só a alçada da intranet (bolsa e régua) pede a gerência. Item acima do desconto máximo do
    // Celta mas dentro da alçada não para aqui: na importação o bloqueio sai liberado pelo usuário
    // INTRANET-ORÇ (comprovanteParaCelta).
    // Item com pedido de ajuste da bolsa ainda sem ajuste também espera por quem tem a permissão.
    const precisaAprovar = (o.acima_alcada && !o.aprovado_em) || ajustesPendentes(o) > 0;
    const r = await this.db.atualizar(id, {
      // com data de retorno marcada, a proposta liberada volta a ADIADO (não a ENVIADO)
      status: precisaAprovar ? 'APROVACAO' : o.retorno_em ? 'ADIADO' : 'ENVIADO',
      enviado_em: precisaAprovar ? null : new Date(),
      usuario_id: usuario?.usuario_id ?? o.usuario_id,
      usuario_nome: usuario?.usuario_nome ?? o.usuario_nome,
      devolvido_por: null,
      devolvido_em: null,
      devolvido_motivo: null,
    });
    // Aviso à gerência só na entrada em APROVAÇÃO (reenviar o que já está lá não repete).
    if (precisaAprovar && o.status !== 'APROVACAO') void this.avisos.orcamentoAprovacao(o);
    return r;
  }

  /** O cliente RECEBEU a proposta (mensagem + PDF pelo WhatsApp da Estação). */
  async entregue(id: string, canal: string) {
    const o = await this.obter(id);
    if (!['ENVIADO', 'FECHADO', 'ADIADO'].includes(o.status)) {
      throw new BadRequestException(`Orçamento ${o.status}: só proposta ENVIADA pode ser entregue ao cliente.`);
    }
    return this.db.atualizar(id, { entregue_canal: canal, entregue_em: new Date() });
  }

  /**
   * PROPOSTA SEM SALVAR — mesma precificação, alçada e papel do orçamento, mas
   * nada vai ao banco. Serve a quem monta a proposta fora da tela (assistente do
   * WhatsApp) e a encaminha a um vendedor, que a registra e segue com a venda.
   * Devolve o texto do WhatsApp, o PDF em base64 e o que exigiria aprovação.
   */
  async proposta(dto: SalvarOrcamentoDto) {
    const cliente = await this.erp.clientePorCodigo(dto.cli_codigo);
    if (!cliente) throw new BadRequestException(`Cliente ${dto.cli_codigo} não encontrado no ERP.`);
    const m = await this.montarItens(dto.itens, cliente, !!dto.presencial, !!dto.meia_nota);
    const bolsa = await this.bolsaSnapshot(dto.rep_codigo, m);
    const acimaAlcada = this.aplicarAlcada(m, bolsa.saldo_apos, bolsa.compensa, bolsa.canal_apos);
    const [pag, cli, repNome] = await Promise.all([
      this.pagamentoDe(dto),
      this.erp.clienteParaPdf(dto.cli_codigo).catch(() => null),
      dto.rep_nome ? Promise.resolve(dto.rep_nome) : this.erp.nomeRepresentante(dto.rep_codigo),
    ]);
    const porCodigo = new Map(m.produtos.map((p) => [p.pro_codigo, p]));
    const n = (v: unknown) => Number(v ?? 0);
    const itens: PdfItem[] = m.linhas.map((l) => {
      const p = porCodigo.get(Number(l.pro_codigo));
      const promoFim = dmy(l.promocao_fim as Date | null);
      const qtd = n(l.quantidade);
      const enc = n(l.qtd_encomenda);
      return {
        pro_codigo: Number(l.pro_codigo),
        descricao: String(l.descricao ?? ''),
        marca: p?.marca ?? null,
        unidade: String(l.unidade ?? 'UN'),
        quantidade: qtd,
        preco_tabela: n(l.preco_tabela),
        desc_pct: n(l.desc_pct),
        preco_unit: n(l.preco_unit),
        preco_base: l.preco_base == null ? null : n(l.preco_base),
        desc_base_pct: l.desc_base_pct == null ? null : n(l.desc_base_pct),
        total: n(l.total),
        promocao_fim: promoFim,
        preco_original: promoFim && p && p.preco_original > n(l.preco_tabela) ? p.preco_original : null,
        qtd_encomenda: enc,
        ...faltaSaldo(qtd - enc, p?.servico ? Number.POSITIVE_INFINITY : p?.estoque_disponivel, 0),
      };
    });
    const dados: PdfOrcamento = {
      numero: 'PRÉVIA',
      emissao: dmy(hojeYmd()) ?? '',
      validade: dmy(this.validade(m.linhas)),
      vendedor: `${repNome} (${dto.rep_codigo})`,
      cliente: this.clientePdf(cli, dto.cli_codigo, cliente.CLI_NOME, cliente.TABELA_PRECO),
      itens,
      // o cliente vê o subtotal pelo preço base: o desconto sobre ele aparece como desconto
      subtotal: m.subtotal_cliente,
      desconto: m.desconto_cliente,
      desc_pct: pctDe(m.desconto_cliente, m.subtotal_cliente),
      total: m.total,
      icms_st: m.icms_st,
      difal: m.difal,
      uf_trib: m.icms_st > 0 || m.difal > 0 ? m.tributacao.uf : null,
      observacao: dto.observacao ?? null,
      pagamento: [pag.cp_descricao, pag.fp_descricao].filter(Boolean).join(' · ') || null,
    };
    const pdf = await gerarPdfOrcamento(dados);
    return {
      texto: mensagemWhatsapp(dados),
      tributacao: { ...m.tributacao, icms_st: m.icms_st, difal: m.difal, sem_aliquota: m.sem_aliquota },
      acima_alcada: acimaAlcada,
      itens_acima_alcada: m.linhas.filter((l) => l.acima_alcada).map((l) => ({ pro_codigo: l.pro_codigo, descricao: l.descricao, preco_unit: l.preco_unit, preco_minimo: l.preco_minimo })),
      bolsa: { pct_antes: bolsa.antes, pct_depois: bolsa.depois, saldo_apos: bolsa.saldo_apos },
      subtotal: m.subtotal,
      desconto: m.desconto_total,
      total: m.total,
      validade: dados.validade,
      arquivo: { nome: `proposta-${dto.cli_codigo}-${hojeYmd()}.pdf`, mime: 'application/pdf', base64: pdf.toString('base64') },
    };
  }

  /** Texto da mensagem + PDF em base64 — o que a Estação manda no chat ativo. */
  async mensagem(id: string) {
    const dados = await this.dadosImpressao(id);
    const pdf = await gerarPdfOrcamento(dados);
    return {
      texto: mensagemWhatsapp(dados),
      arquivo: { nome: `orcamento-${dados.numero}.pdf`, mime: 'application/pdf', base64: pdf.toString('base64') },
    };
  }

  /** `modo` = como o desconto aparece no papel: por item (padrão) ou uma vez, no total. */
  async pdf(id: string, modo?: string): Promise<{ nome: string; dados: Buffer }> {
    const dados = await this.dadosImpressao(id);
    const m: ModoDesconto = modo === 'geral' ? 'geral' : 'item';
    return { nome: `orcamento-${dados.numero}.pdf`, dados: await gerarPdfOrcamento({ ...dados, modo: m }) };
  }

  /**
   * Orçamento salvo + cadastro do cliente + marca dos itens (a marca não é
   * gravada no item; vem do ERP na hora — se o ERP falhar, sai em branco).
   */
  private async dadosImpressao(id: string): Promise<PdfOrcamento> {
    const o = await this.obter(id);
    const itens = o.itens ?? [];
    const [cli, produtos] = await Promise.all([
      this.erp.clienteParaPdf(o.cli_codigo).catch(() => null),
      itens.length
        ? this.promosPortalDe(id).then((portal) => this.produtosPorCodigo(itens.map((i: any) => Number(i.pro_codigo)), o.tabela_preco, o.cli_codigo, portal)).catch(() => [] as ProdutoOrcamento[])
        : Promise.resolve([] as ProdutoOrcamento[]),
    ]);
    const porCodigo = new Map(produtos.map((p) => [p.pro_codigo, p]));
    const { aguardando } = produtos.length ? await this.saldoComLiberacao(produtos.map((p) => p.pro_codigo), produtos) : { aguardando: () => 0 };
    const n = (v: unknown) => Number(v ?? 0);
    const linhas = itens.map((i: any) => {
      const p = porCodigo.get(Number(i.pro_codigo));
      const promoFim = dmy(i.promocao_fim);
      return {
        pro_codigo: Number(i.pro_codigo),
        descricao: String(i.descricao ?? p?.descricao ?? ''),
        marca: p?.marca ?? null,
        unidade: i.unidade ?? p?.unidade ?? 'UN',
        quantidade: n(i.quantidade),
        preco_tabela: n(i.preco_tabela),
        desc_pct: n(i.desc_pct),
        preco_unit: n(i.preco_unit),
        preco_base: i.preco_base ?? null,
        desc_base_pct: i.desc_base_pct ?? null,
        total: n(i.total),
        promocao_fim: promoFim,
        preco_original: promoFim && p && p.preco_original > n(i.preco_tabela) ? p.preco_original : null,
        qtd_encomenda: n(i.qtd_encomenda),
        ...faltaSaldo(n(i.quantidade) - n(i.qtd_encomenda), p?.servico ? Number.POSITIVE_INFINITY : p?.estoque_disponivel, aguardando(Number(i.pro_codigo))),
      };
    });
    const numero = String(o.numero).padStart(6, '0');
    return {
      numero,
      emissao: dmy(o.created_at) ?? '',
      validade: dmy(o.validade),
      vendedor: o.rep_nome ? `${o.rep_nome}${o.rep_codigo != null ? ` (${o.rep_codigo})` : ''}` : o.rep_codigo != null ? String(o.rep_codigo) : '—',
      cliente: this.clientePdf(cli, o.cli_codigo, o.cli_nome, o.tabela_preco),
      itens: linhas,
      // o cliente vê o subtotal pelo preço base (anterior à coluna: o interno, via mapOrcamento)
      subtotal: n(o.subtotal_cliente),
      desconto: n(o.desconto_cliente),
      desc_pct: pctDe(n(o.desconto_cliente), n(o.subtotal_cliente)),
      total: n(o.total),
      icms_st: n(o.icms_st),
      difal: n(o.difal),
      uf_trib: n(o.icms_st) > 0 || n(o.difal) > 0 ? cli?.UF ?? null : null,
      observacao: o.observacao ?? null,
      pagamento: [o.cp_descricao, o.fp_descricao].filter(Boolean).join(' · ') || null,
    };
  }

  /** Bloco do cliente no papel: cadastro do ERP (pode faltar) + nome/tabela do orçamento. */
  private clientePdf(cli: Awaited<ReturnType<OrcamentoErpRepository['clienteParaPdf']>> | null, codigo: number, nome: unknown, tabela: string | null | undefined): PdfOrcamento['cliente'] {
    const endereco = cli ? [cli.ENDERECO, cli.NUMERO].filter((x) => x && String(x).trim()).map((x) => String(x).trim()).join(', ') : null;
    return {
      codigo,
      nome: String(nome ?? cli?.CLI_NOME ?? ''),
      cpf_cnpj: cli?.CPF_CNPJ ?? null,
      rg_ie: cli?.RG_IE ? String(cli.RG_IE).trim() || null : null,
      fone: [cli?.FONE, cli?.CELULAR].filter((x) => x && String(x).trim()).map((x) => String(x).trim()).join(' ') || null,
      endereco: endereco || null,
      bairro: cli?.BAIRRO ? String(cli.BAIRRO).trim() : null,
      cep: cli?.CEP ? String(cli.CEP).trim() : null,
      cidade: cli?.CIDADE ?? null,
      uf: cli?.UF ?? null,
      tabela_nome: nomeTabelaCliente(tabela),
    };
  }

  /**
   * Gestor libera o que passa da alçada do vendedor. Vale para o orçamento em APROVAÇÃO e também
   * para o FECHADO acima da alçada que a importação recusou por falta de aprovação (a aprovação
   * fica registrada e o vendedor importa de novo). Quem aprova precisa das duas permissões que o
   * Celta exige; o código ERP do aprovador vai no bloqueio gravado lá (USU_LIBEROU).
   */
  async aprovar(id: string, usuario?: { usuario_id?: string; usuario_nome?: string }) {
    const o = await this.obter(id);
    const fechadoSemCelta = o.status === 'FECHADO' && !o.celta_orcamento && o.acima_alcada && !o.aprovado_em;
    if (o.status !== 'APROVACAO' && !fechadoSemCelta) throw new BadRequestException('Só orçamento em APROVAÇÃO pode ser aprovado.');

    const u = await this.aprovadorOuErro(usuario?.usuario_id);
    const codigo = Number(u.codigo);

    const r = await this.db.atualizarNoStatus(id, o.status, {
      ...(o.status === 'APROVACAO' ? { status: o.retorno_em ? 'ADIADO' : 'ENVIADO', enviado_em: new Date() } : {}),
      aprovado_por: u.nome,
      aprovado_em: new Date(),
      aprovado_codigo: Number.isFinite(codigo) ? codigo : null,
      aprovado_por_ajuste: false,
    });
    if (!r) throw new ConflictException('O orçamento mudou de situação enquanto você decidia: recarregue a tela.');
    if (o.status === 'APROVACAO') this.avisos.aprovacaoEncerrada(id);
    return r;
  }

  /**
   * Gerência devolve ao vendedor o orçamento em APROVAÇÃO, com o motivo (volta a RASCUNHO para
   * ajuste). Mesmo gate de quem aprova; aprovado_* fica como estava. O reenvio limpa devolvido_*.
   * retorno_em fica: o orçamento adiado que passou pela gerência volta a ADIADO no próximo enviar.
   */
  async devolver(id: string, dto: { usuario_id?: string; motivo: string }) {
    const o = await this.obter(id);
    if (o.status !== 'APROVACAO') throw new BadRequestException('Só orçamento em APROVAÇÃO pode ser devolvido.');
    const u = await this.aprovadorOuErro(dto.usuario_id);
    const gerente = u.nome;
    const motivo = dto.motivo.trim();
    if (!motivo) throw new BadRequestException('Informe o motivo da devolução.');

    const r = await this.db.atualizarNoStatus(id, 'APROVACAO', {
      status: 'RASCUNHO',
      enviado_em: null,
      devolvido_por: gerente,
      devolvido_em: new Date(),
      devolvido_motivo: motivo,
    });
    if (!r) throw new ConflictException('O orçamento mudou de situação enquanto você decidia: recarregue a tela.');
    this.avisos.aprovacaoEncerrada(id);
    void this.avisos.orcamentoDevolvido(o, gerente, motivo);
    return r;
  }

  /** Quem aprova ou devolve precisa das duas permissões que o Celta exige (PERMISSOES_APROVACAO). */
  private async aprovadorOuErro(usuarioId: string | undefined) {
    const u = await this.db.usuarioPorRef(usuarioId);
    if (!u) throw new ForbiddenException('Aprovador não identificado: entre de novo na intranet e tente outra vez.');
    const telas = new Set(u.sis_permissoes.filter((p) => p.editar || p.criar).map((p) => p.tela));
    const faltam = PERMISSOES_APROVACAO.filter((t) => !telas.has(t));
    if (faltam.length) throw new ForbiddenException(`Aprovar ou devolver exige as permissões "liberar bloqueio de orçamento" e "desconto excedido" (faltam: ${faltam.join(', ')}).`);
    return u;
  }

  /* ------------------------------------------------ ajuste da bolsa negativa */

  /**
   * Quem ajusta a bolsa: permissão PERMISSAO_AJUSTE_BOLSA (editar ou criar), nunca no próprio
   * orçamento (quem o lançou ou o vendedor dele) e só antes do fechamento.
   */
  private async ajustadorDaBolsa(o: Awaited<ReturnType<OrcamentoService['obter']>>, usuarioId: string | undefined) {
    const u = await this.db.usuarioPorRef(usuarioId);
    if (!u) throw new ForbiddenException('Usuário não identificado: entre de novo na intranet e tente outra vez.');
    if (!u.sis_permissoes.some((p) => p.tela === PERMISSAO_AJUSTE_BOLSA && (p.editar || p.criar))) {
      throw new ForbiddenException(`Ajustar a bolsa exige a permissão "ajustar bolsa negativa" (${PERMISSAO_AJUSTE_BOLSA}).`);
    }
    const proprio = (!!o.usuario_id && (o.usuario_id === u.id || o.usuario_id === u.codigo)) || (u.vendas_rep_codigo != null && u.vendas_rep_codigo === o.rep_codigo);
    if (proprio) throw new ForbiddenException('Não é permitido ajustar o próprio orçamento.');
    if (!STATUS_EDITAVEL.has(o.status)) throw new BadRequestException(`Orçamento ${o.status}: a bolsa só é ajustada antes do fechamento.`);
    return u;
  }

  /**
   * Ajuste da bolsa negativa numa linha: `valor` é quanto da linha AINDA sai da bolsa (entre o
   * negativo da linha, calculado aqui com o piso vigente, e 0). Dentro da alçada o ajuste conta
   * como aprovação (quem ajustou libera o bloqueio no Celta); acima dela, não. Com todos os
   * pedidos de ajuste atendidos, o orçamento em APROVAÇÃO que não depende da gerência vai a ENVIADO.
   */
  async ajustarBolsa(id: string, proCodigo: number, dto: AjusteBolsaDto) {
    const o = await this.obter(id);
    const u = await this.ajustadorDaBolsa(o, dto.usuario_id);
    const item = (o.itens ?? []).find((i) => i.pro_codigo === proCodigo);
    if (!item) throw new NotFoundException(`Produto ${proCodigo} não está no orçamento.`);
    const [{ piso }, servicos] = await Promise.all([this.pisoVigente(mesComissional()), this.erp.codigosDeServico().catch(() => [] as number[])]);
    const negativo = negativoDaLinha(item, piso);
    const v = validarAjuste({
      negativo_linha: negativo,
      valor: dto.valor,
      quantidade: item.quantidade,
      motivo: dto.motivo,
      justificativa: dto.justificativa,
      proprio: false,
      servico: servicos.includes(proCodigo),
    });
    if (!v.ok) throw new BadRequestException(v.erro);
    const nome = u.nome;
    const codigo = Number(u.codigo);
    const aprova = !o.acima_alcada && !o.aprovado_em;
    const libera = o.status === 'APROVACAO' && (!o.acima_alcada || !!o.aprovado_em) && ajustesPendentes(o, proCodigo) === 0;
    await this.db.salvarAjuste(
      {
        orcamento_id: id,
        pro_codigo: proCodigo,
        cli_codigo: o.cli_codigo,
        rep_codigo: o.rep_codigo,
        quantidade: item.quantidade,
        assumido_unit: v.assumido_unit,
        negativo_linha: negativo,
        motivo: dto.motivo,
        justificativa: dto.justificativa.trim(),
        ajustado_id: u.id,
        ajustado_por: nome,
        ajustado_codigo: Number.isFinite(codigo) ? codigo : null,
      },
      {
        ...(aprova ? { aprovado_por: nome, aprovado_em: new Date(), aprovado_codigo: Number.isFinite(codigo) ? codigo : null, aprovado_por_ajuste: true } : {}),
        ...(libera ? { status: o.retorno_em ? 'ADIADO' : 'ENVIADO', enviado_em: new Date() } : {}),
        updated_at: new Date(),
      },
    );
    if (libera) this.avisos.aprovacaoEncerrada(id);
    return this.obter(id);
  }

  /**
   * Desfaz o ajuste da linha (mesmas travas de quem ajusta). Sem ajuste restante, a aprovação que
   * veio do ajuste cai; ENVIADO/ADIADO com pedido de ajuste de novo pendente volta a APROVAÇÃO.
   */
  async removerAjusteBolsa(id: string, proCodigo: number, usuarioId?: string) {
    const o = await this.obter(id);
    await this.ajustadorDaBolsa(o, usuarioId);
    await this.db.apagarAjuste(id, proCodigo);
    const restantes = (o.ajustes_bolsa ?? []).filter((a) => a.pro_codigo !== proCodigo);
    const cab: Prisma.ven_orcamentoUncheckedUpdateInput = {};
    if (!restantes.length && o.aprovado_por_ajuste) Object.assign(cab, { aprovado_por: null, aprovado_em: null, aprovado_codigo: null, aprovado_por_ajuste: false });
    const volta = ['ENVIADO', 'ADIADO'].includes(o.status) && ajustesPendentes({ itens: o.itens, ajustes_bolsa: restantes }) > 0;
    if (volta) Object.assign(cab, { status: 'APROVACAO', enviado_em: null });
    if (!Object.keys(cab).length) return this.obter(id);
    const r = await this.db.atualizar(id, cab);
    if (volta) void this.avisos.orcamentoAprovacao(r);
    return this.obter(id);
  }

  /**
   * Linhas de NF do atacado (empresa 3) dos pares cliente + produto desde o dia de `inicio`, e as
   * NFs que o Celta liga a cada orçamento importado (a do orçamento e a do condicional). ERP fora →
   * casa só pela janela.
   */
  private async nfsParaCasar(pares: { cli_codigo: number; pro_codigo: number }[], celtas: number[], inicio: Date) {
    const dia = new Date(inicio);
    dia.setHours(0, 0, 0, 0);
    const meses = Math.ceil((Date.now() - dia.getTime()) / (30 * 86_400_000)) + 1;
    const desde = `${dia.getFullYear()}${String(dia.getMonth() + 1).padStart(2, '0')}${String(dia.getDate()).padStart(2, '0')}`;
    const t = cronometro(this.parametros().log_lento_ms);
    const [nfOrc, linhas] = await Promise.all([
      t.etapa('celta', this.erp.nfsDosOrcamentosCelta(celtas).catch((e) => {
        this.logger.warn(`NF dos orçamentos do Celta indisponível (casa pela janela): ${(e as Error).message}`);
        return new Map<number, { nf: number | null; condicionais_nfs: number[] }>();
      })),
      // com o teto ligado vem também o PRECO2 da linha (bolsa nas NFs do orçamento)
      t.etapa('bi', this.oportunidadesParaBolsa(meses).then((lotes) => this.bi.linhasNfAjuste(pares, desde, lotes, this.tetoVigente().teto))),
    ]);
    t.fim(`casamento (${pares.length} pares, ${celtas.length} orçamentos do Celta)`, (m) => this.logger.warn(m));
    const nfs = linhas.map((l) => ({ ...l, emissao: new Date(`${l.emissao}T00:00:00`) }));
    // a série vem da própria linha do BI (NFS é única por empresa); NF fora das linhas não casa
    const chave = (n: number): NfChave => ({ empresa: 3, serie: nfs.find((l) => l.nfs === n)?.serie ?? '', nfs: n });
    const doCelta = (celta: number | null) => {
      const n = celta ? nfOrc.get(celta) : undefined;
      return { nf_orcamento: n?.nf != null ? chave(n.nf) : null, nfs_condicional: (n?.condicionais_nfs ?? []).map(chave) };
    };
    return { linhas: nfs, doCelta };
  }

  /**
   * Casa os ajustes com as NFs do atacado (empresa 3): NF gravada no orçamento do Celta, NF do
   * condicional, senão a primeira NF do cliente + produto + vendedor na janela da importação
   * (ajuste-bolsa.ts).
   */
  private async casarAjustesComNf(ajustes: Awaited<ReturnType<OrcamentoPrismaRepository['ajustes']>>, piso: number) {
    const importados = ajustes.filter((a) => a.celta_importado_em && a.celta_orcamento);
    if (!importados.length) return casarAjustes(ajustes.map((a) => paraCasar(a, { nf_orcamento: null, nfs_condicional: [] })), [], { piso, hoje: new Date() });
    const inicio = new Date(Math.min(...importados.map((a) => a.celta_importado_em!.getTime())));
    const { linhas, doCelta } = await this.nfsParaCasar(importados, importados.map((a) => a.celta_orcamento!), inicio);
    return casarAjustes(ajustes.map((a) => paraCasar(a, doCelta(a.celta_orcamento))), linhas, { piso, hoje: new Date() });
  }

  /** Recálculo de cache em segundo plano que falhou: o último valor segue servido. */
  private avisoCache(chave: string, e: Error) {
    this.logger.warn(`Recálculo em segundo plano falhou (${chave}): ${e.message}`);
  }

  private ajusteCache = new CacheVelho<ReturnType<typeof casarAjustes>['linhas']>(5 * 60_000, 30 * 60_000, (c, e) => this.avisoCache(`ajustes ${c}`, e));

  /**
   * Efetivo dos ajustes do vendedor por linha de NF (estorno da devolução negativo), dos
   * orçamentos importados nos últimos `meses` — cache por vendedor: 5 minutos novo, e até
   * 30 minutos servindo o último valor enquanto recalcula. Falha do BI/ERP sem valor
   * guardado não derruba a bolsa: o ajuste fica fora (não guardado) até a próxima leitura.
   */
  private efetivoAjustes(rep: number, meses: number, piso: number, direto = false) {
    const calcular = () => this.ajustesCasados(rep, meses, piso);
    return (direto ? calcular() : this.ajusteCache.ler(`${rep}|${meses}|${piso}`, calcular)).catch((e) => {
      this.logger.warn(`Ajustes da bolsa indisponíveis (rep ${rep}): ${(e as Error).message}`);
      return [] as ReturnType<typeof casarAjustes>['linhas'];
    });
  }

  /** Ajustes importados nos últimos `meses` casados com as NFs; lança se o BI/ERP falhar. */
  private async ajustesCasados(rep: number, meses: number, piso: number) {
    const desde = new Date();
    desde.setHours(0, 0, 0, 0);
    desde.setMonth(desde.getMonth() - meses);
    const ajustes = await this.db.ajustes({ rep, importadosDesde: desde });
    return ajustes.length ? (await this.casarAjustesComNf(ajustes, piso)).linhas : [];
  }

  /* --------------------------------------------------- extrato da bolsa */

  private casamentoCache = new CacheVelho<Awaited<ReturnType<OrcamentoService['casarFechados']>>>(5 * 60_000, 30 * 60_000, (c, e) =>
    this.avisoCache(`casamento rep ${c}`, e),
  );

  /**
   * Orçamentos FECHADOS do vendedor (desfecho nos últimos CASAMENTO_MESES) casados com as NFs do
   * atacado — a mesma leitura serve a lista, o orçamento, o extrato e as vendas dos auxiliares
   * na gestão do atacado, para todos baterem. Cache por vendedor: 5 minutos novo, e até 30
   * minutos servindo o último valor enquanto recalcula; erro não fica em cache.
   */
  casamentoDoRep(rep: number, direto = false) {
    return direto ? this.casarFechados(rep) : this.casamentoCache.ler(String(rep), () => this.casarFechados(rep));
  }

  /** Início da janela do casamento: hoje 00:00 menos CASAMENTO_MESES. */
  private desdeCasamento() {
    const desde = new Date();
    desde.setHours(0, 0, 0, 0);
    desde.setMonth(desde.getMonth() - CASAMENTO_MESES);
    return desde;
  }

  /**
   * Aquecimento da bolsa: recalcula o casamento e os ajustes (janela do card/extrato e da lista)
   * de cada vendedor com orçamento FECHADO na janela, um por vez, e guarda no cache — a leitura
   * da tela encontra o valor pronto. Falha de um vendedor não para os demais.
   */
  async aquecerBolsa() {
    const inicio = Date.now();
    const { piso } = await this.pisoVigente(mesComissional());
    const reps = await this.db.repsComFechados(this.desdeCasamento());
    let falhas = 0;
    const lentos: Array<{ rep: number; ms: number }> = [];
    for (const rep of reps) {
      const t = Date.now();
      try {
        await this.casamentoCache.renovar(String(rep), () => this.casarFechados(rep));
        for (const meses of [2, CASAMENTO_MESES]) {
          await this.ajusteCache.renovar(`${rep}|${meses}|${piso}`, () => this.ajustesCasados(rep, meses, piso));
        }
      } catch (e) {
        falhas++;
        this.logger.warn(`Aquecimento da bolsa falhou (rep ${rep}): ${(e as Error).message}`);
      }
      lentos.push({ rep, ms: Date.now() - t });
    }
    return { vendedores: reps.length, falhas, ms: Date.now() - inicio, lentos };
  }

  private async casarFechados(rep: number) {
    const fechados = await this.db.fechadosParaCasar(rep, this.desdeCasamento());
    if (!fechados.length) return { linhas: [] as Awaited<ReturnType<OrcamentoService['nfsParaCasar']>>['linhas'], ...casarOrcamentos([], []) };
    // sem importação no Celta, a janela começa no desfecho
    const inicio = (f: (typeof fechados)[number]) => f.celta_importado_em ?? f.desfecho_em!;
    const { linhas, doCelta } = await this.nfsParaCasar(
      fechados.flatMap((f) => f.itens.map((i) => ({ cli_codigo: f.cli_codigo, pro_codigo: i.pro_codigo }))),
      fechados.map((f) => f.celta_orcamento).filter((n): n is number => n != null),
      new Date(Math.min(...fechados.map((f) => inicio(f).getTime()))),
    );
    const orcs: OrcParaCasar[] = fechados.map((f) => ({
      id: f.id, numero: f.numero, cli_codigo: f.cli_codigo, rep_codigo: f.rep_codigo ?? rep, inicio: inicio(f),
      ...doCelta(f.celta_importado_em ? f.celta_orcamento : null),
      itens: f.itens,
    }));
    return { linhas, ...casarOrcamentos(orcs, linhas) };
  }

  /** Bolsa gerada nas NFs por orçamento FECHADO do vendedor, com o piso de hoje e o ajuste efetivo de cada linha. */
  private async bolsaNfDoRep(rep: number, piso: number, servicos: Set<number>) {
    const [c, ajustes] = await Promise.all([this.casamentoDoRep(rep), this.efetivoAjustes(rep, CASAMENTO_MESES, piso)]);
    const linhas = c.linhas.map((l) => ({ ...l, servico: servicos.has(l.pro_codigo), ajuste: 0 }));
    atribuirAjustes(linhas, ajustes);
    return bolsaNfPorOrcamento(c.porOrcamento, linhas, piso, this.tetoVigente().teto);
  }

  /**
   * Extrato da bolsa do vendedor num dos últimos 6 meses comissionais: cada linha de NF do mês
   * com o que pôs na bolsa (piso de hoje, como o card) e o orçamento que a gerou. `totais.card_saldo`
   * é o saldo do card no mesmo mês pela mesma leitura (`mesDaBolsa`); `diferenca` ≠ 0 aponta
   * linha que o card conta e o extrato não mostra (ex.: ajuste casado com NF de outro vendedor).
   */
  async extratoBolsa(rep: number, ano?: number, mes?: number) {
    const atual = mesComissional();
    const meses = [{ ano: atual.ano, mes: atual.mes }, ...mesesAnteriores(atual.ano, atual.mes, 5)];
    const k = ano == null && mes == null ? 0 : meses.findIndex((m) => m.ano === ano && m.mes === mes);
    if (k < 0) throw new BadRequestException(`ano/mes: escolha um dos últimos 6 meses comissionais (${meses.map((m) => `${m.mes}/${m.ano}`).join(', ')}).`);
    const periodo = meses[k];
    const t = cronometro(this.parametros().log_lento_ms);
    const [{ piso, linha }, servicos] = await t.etapa('piso', Promise.all([this.pisoVigente(atual), this.servicosDoErp()]));
    const { teto } = this.tetoVigente();
    // lotes e ajustes que alcançam o mês escolhido (no mês atual, os mesmos do card)
    const lotes = await t.etapa('lotes', this.oportunidadesParaBolsa(k + 2));
    // o casamento das linhas é o mesmo que deu o absorvido do card (mesDaBolsa)
    const [rows, [v, ajustes, cas]] = await Promise.all([
      t.etapa('linhas', this.bi.linhasExtrato(rep, periodo.ano, periodo.mes, lotes, servicos, teto)),
      t.etapa('mes', this.mesDaBolsa(rep, periodo, piso, servicos, lotes, k + 2, teto)),
    ]);
    // nº impresso e chave da NF: a view do BI os traz nulos (Stage_Vendas não carrega esses campos);
    // completa pelo ERP só o que veio vazio. ERP fora → ficam nulos, o extrato sai assim mesmo.
    const faltam = rows.filter((r) => r.empresa === 3 && (r.nota_fiscal == null || r.chave_nfe == null)).map((r) => r.nfs);
    if (faltam.length) {
      const doErp = await t.etapa('nf_erp', this.erp.numerosNfSaida(faltam).catch((e) => {
        this.logger.warn(`Nº e chave das NFs indisponíveis no ERP (extrato sai sem eles): ${(e as Error).message}`);
        return new Map<number, { nota_fiscal: number | null; chave_nfe: string | null }>();
      }));
      for (const r of rows) {
        const n = r.empresa === 3 ? doErp.get(r.nfs) : undefined;
        if (n) { r.nota_fiscal ??= n.nota_fiscal; r.chave_nfe ??= n.chave_nfe; }
      }
    }
    t.fim(`extrato rep ${rep} ${periodo.mes}/${periodo.ano}`, (m) => this.logger.warn(m));
    const indice = new Map((cas?.linhas ?? []).map((l, i) => [`${l.empresa}|${l.serie}|${l.nfs}|${l.item}`, i]));
    const casadasDe = (r: { empresa: number; serie: string; nfs: number; item: number }) => {
      const i = indice.get(`${r.empresa}|${r.serie}|${r.nfs}|${r.item}`);
      return i == null ? [] : (cas!.porLinha.get(i) ?? []);
    };
    // Venda em promoção do portal B2B e liquidação/campanha da intranet: o BI não as marca; vêm da NF casada (como no card).
    const linhas = rows
      .sort((a, b) => a.nfs - b.nfs || a.item - b.item)
      .map((r) => ({
        ...r,
        ajuste: 0,
        promo_portal: r.devolucao ? 0 : fracaoPromoPortal(Math.abs(r.quantidade), casadasDe(r)),
        fora_bolsa: fracaoCasada(Math.abs(r.quantidade), casadasDe(r), 'fora_bolsa'),
      }));
    atribuirAjustes(linhas, ajustes);
    // teto por linha na NF emitida a partir da vigência (a mesma conta do BI no card)
    const itens = linhas.map((r) => ({ r, v: valoresLinha(r, piso, corteNaData(teto, r.emissao), teto.pct), casadas: casadasDe(r) }));
    const notas = new Map<string, typeof itens>();
    for (const x of itens) {
      const chave = `${x.r.empresa}|${x.r.serie}|${x.r.nfs}`;
      notas.set(chave, [...(notas.get(chave) ?? []), x]);
    }
    const soma = (its: typeof itens, f: (x: (typeof itens)[number]) => number) => round2(its.reduce((s, x) => s + f(x), 0));
    const nfs = [...notas.values()]
      .map((its) => {
        const nf = its[0].r;
        return {
          empresa: nf.empresa, serie: nf.serie, nfs: nf.nfs, nota_fiscal: nf.nota_fiscal, chave_nfe: nf.chave_nfe, emissao: nf.emissao, devolucao: nf.devolucao,
          cli_codigo: nf.cli_codigo, cli_nome: nf.cli_nome,
          orcamentos: [...new Map(its.flatMap((x) => x.casadas).map((c) => [c.orcamento_id, { id: c.orcamento_id, numero: c.numero }])).values()],
          // serviço e a parte em liquidação/campanha ficam fora da bolsa: nem na venda líquida da NF
          venda_liquida: soma(its, (x) => x.v.liquido),
          custo_piso: soma(its, (x) => x.v.custo_piso),
          saldo: soma(its, (x) => x.v.saldo),
          absorvido: soma(its, (x) => x.v.absorvido),
          ajuste: soma(its, (x) => x.v.ajuste),
          itens: its.map(({ r, v, casadas }) => ({
            item: r.item, pro_codigo: r.pro_codigo, pro_descricao: r.pro_descricao, quantidade: r.quantidade, unitario: r.unitario,
            // custo, custo_nf e custo_piso são da linha inteira (quantidade × unitário), com sinal
            liquido: round2(r.liquido), custo: round2(r.custo_bolsa), custo_oportunidade: r.custo_oportunidade, custo_nf: round2(r.custo_produto),
            custo_piso: round2(v.custo_piso), saldo: round2(v.saldo), promocao: r.promocao, absorvido: round2(v.absorvido), ajuste: round2(v.ajuste),
            servico: r.servico, promo_portal: r.promo_portal, fora_bolsa: r.fora_bolsa,
            orcamento: casadas[0] ? { id: casadas[0].orcamento_id, numero: casadas[0].numero, preco_unit: casadas[0].preco_unit_orc, custo_ref: casadas[0].custo_ref } : null,
          })),
        };
      })
      .sort((a, b) => b.emissao.localeCompare(a.emissao) || b.nfs - a.nfs);
    const totais = conciliar(linhas, piso, teto);
    const card = calcularBolsa({ receita_mtd: v.venda_liquida, custo_mtd: v.custo, desconto_mtd: v.desconto, absorvido_mtd: v.absorvido, ajuste_mtd: ajustes.reduce((s, l) => s + l.efetivo, 0), excedente_mtd: v.excedente, piso, linha }).saldo;
    return { periodo, piso, rep_codigo: rep, nfs, totais: { ...totais, card_saldo: card, diferenca: round2(totais.saldo - card) } };
  }

  /** Relação dos ajustes pelo período do ajuste, com o efetivo e a situação do casamento com a NF. */
  async listarAjustesBolsa(f: { de?: string; ate?: string; rep?: number; ajustador?: string; motivo?: string; pro?: number }) {
    const ate = f.ate ? new Date(`${f.ate}T00:00:00`) : undefined;
    if (ate) ate.setDate(ate.getDate() + 1);
    const [ajustes, { piso }] = await Promise.all([
      this.db.ajustes({ rep: f.rep, pro: f.pro, motivo: f.motivo, ajustador: f.ajustador, de: f.de ? new Date(`${f.de}T00:00:00`) : undefined, ate }),
      this.pisoVigente(mesComissional()),
    ]);
    const casado = new Map((await this.casarAjustesComNf(ajustes, piso)).ajustes.map((c) => [c.id, c]));
    const itens = await this.comRepNome(
      ajustes.map((a) => {
        const c = casado.get(a.id);
        return {
          id: a.id,
          orcamento_id: a.orcamento_id,
          orcamento_numero: a.orcamento_numero,
          celta_orcamento: a.celta_orcamento,
          cli_codigo: a.cli_codigo,
          cli_nome: a.cli_nome,
          rep_codigo: a.rep_codigo,
          rep_nome: a.rep_nome,
          pro_codigo: a.pro_codigo,
          descricao: a.descricao,
          quantidade: a.quantidade,
          valor_ajustado: round2(a.assumido_unit * a.quantidade),
          efetivo: c?.efetivo ?? 0,
          situacao: c?.situacao ?? 'SEM_CELTA',
          motivo: a.motivo,
          justificativa: a.justificativa,
          ajustado_por: a.ajustado_por,
          ajustado_em: a.ajustado_em,
          nfs: (c?.nfs ?? []).map((n) => ({ serie: n.serie, nfs: n.nfs, emissao: n.emissao.toLocaleDateString('sv-SE'), quantidade: n.quantidade, efetivo: n.efetivo, devolucao: n.devolucao })),
        };
      }),
    );
    return {
      itens,
      totais: { ajustado: round2(itens.reduce((s, i) => s + i.valor_ajustado, 0)), efetivo: round2(itens.reduce((s, i) => s + i.efetivo, 0)) },
    };
  }

  /**
   * Comprovante de aprovação para a importação: o conjunto exato de itens acima do teto do Celta
   * (prévia da API), assinado com a chave privada da intranet, com quem liberou e quem pediu em
   * código ERP. Sem item acima do teto não há comprovante. Quem libera no bloqueio:
   * - orçamento aprovado pela gerência na intranet → o gestor que aprovou;
   * - dentro da alçada do vendedor (sem aprovação) → o usuário INTRANET-ORÇ, exclusivo deste caso;
   * - acima da alçada sem aprovação → a importação para aqui e a gerência aprova.
   */
  private async comprovanteParaCelta(o: ReturnType<OrcamentoPrismaRepository['mapOrcamento']>, corpo: ReturnType<typeof corpoParaCelta>) {
    const previa = await this.celta.excedentes(o.empresa, corpo);
    if (!previa.itens.length) return undefined;
    const codigoGestor = o.aprovado_em ? (o.aprovado_codigo ?? Number((await this.db.usuarioPorNome(o.aprovado_por))?.codigo)) : undefined;
    const liberador = liberadorDoBloqueio(!!o.aprovado_em, !!o.acima_alcada, codigoGestor, this.parametros().celta_usuario_alcada);
    if ('erro' in liberador) throw new BadRequestException(liberador.erro);
    const aprovador = liberador.codigo;
    const quemPediu = (await this.db.usuarioPorRef(o.usuario_id))?.codigo ?? (await this.db.usuarioDoRep(o.rep_codigo))?.codigo;
    const solicitante = Number(quemPediu);
    return assinarComprovante(
      {
        empresa: o.empresa,
        cli_codigo: o.cli_codigo,
        aprovador,
        solicitante: Number.isFinite(solicitante) && solicitante > 0 ? solicitante : aprovador,
        justificativa: soAscii(justificativaAlcada(o)).slice(0, 500),
        valor_descto: previa.valor_descto,
        itens: previa.itens,
      },
      // lida direto do ambiente e só aqui: parametros() sai na resposta de GET /orcamento/regua
      process.env.ORCAMENTO_APROVACAO_CHAVE_PRIVADA,
    );
  }

  /**
   * Bolsa do orçamento congelada no FECHADO: o piso em vigor hoje e o resultado do orçamento
   * contra ele, dos itens gravados. Sem piso (BI fora) fecha mesmo assim, com as colunas nulas —
   * a leitura calcula depois com o piso do dia (`bolsa_aprox`).
   */
  private async bolsaNoFechamento(o: Awaited<ReturnType<OrcamentoService['obter']>>) {
    try {
      const [{ piso }, servicos] = await Promise.all([this.pisoVigente(mesComissional()), this.servicosDoErp()]);
      // fecha hoje: o teto por linha entra só com a regra já em vigor
      const { teto, ativo } = this.tetoVigente();
      return { piso_bolsa: piso, bolsa_orcamento: bolsaDoOrcamento(o.itens ?? [], o.ajustes_bolsa ?? [], piso, new Set(servicos), ativo ? teto.corte : 0, teto.pct) };
    } catch (e) {
      this.logger.warn(`Bolsa do orçamento ${o.numero} não gravada no fechamento: ${(e as Error).message}`);
      return {};
    }
  }

  async desfecho(id: string, dto: DesfechoOrcamentoDto) {
    const o = await this.obter(id);
    if (['FECHADO', 'PERDIDO', 'CANCELADO', 'SUBSTITUIDO'].includes(o.status)) {
      throw new BadRequestException(`Orçamento já está ${o.status}.`);
    }
    if (dto.resultado === 'PERDIDO' && !dto.motivo) throw new BadRequestException('Informe o motivo da perda.');
    // "Cliente adiou" só existe com data de retorno: sem ela o motivo virava saída fácil para
    // qualquer orçamento. O orçamento não encerra: fica ADIADO (vivo, editável) até o dia do
    // retorno, quando o vendedor é avisado. A data é o dia de Cuiabá.
    if (dto.resultado === 'PERDIDO' && dto.motivo === 'CLIENTE_ADIOU' && !dto.retorno_em) {
      throw new BadRequestException('Cliente adiou: informe a data de retorno ao cliente.');
    }
    // "Sem resposta" só depois do prazo contado do envio (dia de Cuiabá); orçamento nunca
    // enviado (RASCUNHO) não tem como estar sem resposta.
    if (dto.resultado === 'PERDIDO' && dto.motivo === 'SEM_RESPOSTA') {
      const { prazoDias } = cfgSemResposta();
      if (!o.enviado_em) throw new BadRequestException('Sem resposta só vale para orçamento enviado ao cliente.');
      const base = diaCuiaba(new Date(o.enviado_em));
      if (!podeSemResposta(base, diaCuiaba(new Date()), prazoDias)) {
        throw new BadRequestException(msgSemResposta(base, prazoDias, 'envio'));
      }
    }
    if (dto.retorno_em) {
      if (dto.resultado !== 'PERDIDO' || dto.motivo !== 'CLIENTE_ADIOU') {
        throw new BadRequestException('Data de retorno só vale para perda com motivo "Cliente adiou".');
      }
      const base = new Date(`${diaCuiaba(new Date())}T00:00:00Z`).getTime();
      const dia = (n: number) => new Date(base + n * 86_400_000).toISOString().slice(0, 10);
      // ida e volta pelo Date recusa dia inexistente (2026-11-31 viraria 01/12 calado)
      const valida = new Date(`${dto.retorno_em}T00:00:00Z`);
      if (isNaN(valida.getTime()) || valida.toISOString().slice(0, 10) !== dto.retorno_em) {
        throw new BadRequestException('Data de retorno inválida.');
      }
      if (dto.retorno_em < dia(1) || dto.retorno_em > dia(90)) {
        throw new BadRequestException('A data de retorno deve ficar entre amanhã e 90 dias.');
      }
    }
    // Oferta no fechamento: o item precisa seguir APROVADO (encerrado ou voltado a pendente não vale
    // mais o preço) e caber no limite e no máximo do cliente com o vendido relido agora. A leitura e a gravação do FECHADO
    // correm sob a trava dos itens: dois fechamentos juntos não passam os dois pelo mesmo saldo.
    const daOferta = dto.resultado === 'FECHADO' ? (o.itens ?? []).filter((i) => i.oferta_item_id != null && !i.fora_promocao) : [];
    const ids = [...new Set<number>(daOferta.map((i) => Number(i.oferta_item_id)))];
    const fechar = async () => {
      if (ids.length) {
        const [itensOferta, vendidas, doCliente] = await Promise.all([
          Promise.all(ids.map((x) => this.ofertas.item(x))),
          this.ofertas.vendidas(ids),
          this.ofertas.vendidasDoCliente(ids, o.cli_codigo),
        ]);
        const restamPorItem = new Map<number, number | null>();
        const teto = new Map<number, number | null>();
        const restamCliente = new Map<number, number | null>();
        const pares = new Map<number, { pro_codigo: number; descricao: string | null }>();
        const liberado = new Map<number, number | null>();
        itensOferta.forEach((it, k) => {
          if (it?.par_pro_codigo != null) {
            const par = { pro_codigo: it.par_pro_codigo, proporcao: Number(it.par_proporcao ?? 1) };
            pares.set(ids[k], { pro_codigo: par.pro_codigo, descricao: it.par_descricao });
            liberado.set(ids[k], liberadoPeloPar(o.itens ?? [], par));
          }
          restamPorItem.set(ids[k], it ? restam(it.limite_qtd, vendidas.get(ids[k])?.qtd ?? 0) : null);
          teto.set(ids[k], it?.limite_cliente ?? null);
          restamCliente.set(ids[k], it ? restam(it.limite_cliente, doCliente.get(ids[k]) ?? 0) : null);
        });
        const erros = daOferta
          .filter((i) => itensOferta[ids.indexOf(Number(i.oferta_item_id))]?.status !== 'APROVADO')
          .map((i) => `Item ${i.item} (${i.descricao}): a oferta não está mais aprovada — refaça a linha pelo preço atual.`);
        // preço gravado conferido contra o nível que a quantidade do item alcança hoje
        const qtdItem = new Map<number, number>();
        for (const i of daOferta) qtdItem.set(Number(i.oferta_item_id), (qtdItem.get(Number(i.oferta_item_id)) ?? 0) + Number(i.quantidade));
        for (const i of daOferta) {
          const it = itensOferta[ids.indexOf(Number(i.oferta_item_id))];
          if (it?.status !== 'APROVADO') continue;
          const qtd = qtdItem.get(Number(i.oferta_item_id)) ?? 0;
          // ponytail: a linha não guarda de qual coluna (PRECO2/PRECO5) veio a oferta; aceita o nível de qualquer das duas tabelas
          const confere = (['PRECO2', 'PRECO5'] as const).some((col) => {
            const base = col === 'PRECO2' ? it.preco_t2 : it.preco_t5;
            if (base == null) return false;
            const preco = precoNoNivel(Number(base), Number(it.qtd_minima ?? 1), niveisDaTabela({ niveis: it.niveis ?? [] }, col, Infinity), qtd);
            return preco != null && round2(preco) === round2(Number(i.preco_tabela));
          });
          if (!confere) erros.push(`Item ${i.item} (${i.descricao}): o preço na oferta mudou — refaça a linha pelo preço atual.`);
        }
        erros.push(...excedeLimite(daOferta, restamPorItem));
        erros.push(...excedeLimite(daOferta, restamCliente, msgTeto(teto)));
        erros.push(...excedeLimite(daOferta, liberado, msgPar(pares)));
        if (erros.length) throw new BadRequestException(erros);
      }
      if (o.status === 'APROVACAO') this.avisos.aprovacaoEncerrada(id);
      // aviso de retorno pendente sai: reagendado ganha outro no novo dia; encerrado não tem mais retorno
      if (o.status === 'ADIADO') this.avisos.retornoEncerrado(id);
      return this.gravarDesfecho(o, dto);
    };
    // o item que zera o limite sai de vigência sozinho: vigente() deixa de aplicar e apurar() grava LIMITE
    return ids.length ? this.ofertas.comTrava(ids, fechar) : fechar();
  }

  private async gravarDesfecho(o: Awaited<ReturnType<OrcamentoService['obter']>>, dto: DesfechoOrcamentoDto) {
    const id = o.id;
    return this.db.atualizar(id, {
      ...(dto.resultado === 'FECHADO' ? await this.bolsaNoFechamento(o) : {}),
      status: dto.retorno_em ? 'ADIADO' : dto.resultado,
      retorno_em: dto.retorno_em ? new Date(`${dto.retorno_em}T00:00:00Z`) : null,
      // Perdido/reagendado sobre um ADIADO guarda o desfecho_em de quando o motivo foi apontado
      // (o CRM o lê como motivo_em): fazer o retorno combinado não vira apontamento fora do prazo.
      // Sem resposta é a exceção: a data é a do contato sem retorno, que conta o prazo da sugestão de contato.
      desfecho_em: (o.status === 'ADIADO' && dto.resultado === 'PERDIDO' && dto.motivo !== 'SEM_RESPOSTA' && o.desfecho_em) || new Date(),
      desfecho_motivo: dto.resultado === 'PERDIDO' ? dto.motivo : null,
      desfecho_ref: dto.referencia ?? null,
      // a devolução da gerência se resolve com o desfecho; reaberto, o orçamento não a mostra de novo
      devolvido_por: null,
      devolvido_em: null,
      devolvido_motivo: null,
      observacao: dto.observacao ? `${o.observacao ? o.observacao + '\n' : ''}${dto.observacao}` : o.observacao,
    });
  }

  /**
   * Manda o orçamento FECHADO ao Celta pela api-vendas-service e guarda o nº gerado.
   * Já importado → devolve o nº guardado sem chamar a API. A chave de idempotência
   * é por orçamento: uma falha de rede depois da gravação não duplica no ERP.
   */
  /**
   * Item que entrou com DIFAL zero por falta de alíquota no Celta (ALIQUOTAS_ICMS_UF_DESTINO) é
   * recalculado antes de ir ao ERP: cadastrada a alíquota, o orçamento passa a levar o DIFAL. Ainda
   * sem alíquota, para aqui com os produtos a cadastrar — a API do Celta recusaria do mesmo jeito.
   */
  private async difalPendente(o: Awaited<ReturnType<OrcamentoService['obter']>>) {
    if (o.tributacao !== 'DIFAL' || !o.itens?.length) return o;
    const servicos = new Set(await this.erp.codigosDeServico().catch(() => [] as number[]));
    if (!o.itens.some((i) => i.difal_pct == null && !servicos.has(i.pro_codigo))) return o;
    const cliente = await this.erp.clientePorCodigo(o.cli_codigo);
    if (!cliente) throw new BadRequestException(`Cliente ${o.cli_codigo} não encontrado no ERP.`);
    const t = await this.tributar(
      o.itens.map((i) => ({ pro_codigo: i.pro_codigo, total: Number(i.total), servico: servicos.has(i.pro_codigo) })),
      cliente,
      !!o.presencial,
      !!o.meia_nota,
    );
    if (t.resumo.regime !== 'DIFAL') return o; // o cliente mudou de situação: a importação decide com o que está gravado
    if (t.sem_aliquota.length) {
      throw new BadRequestException(
        `Produto ${t.sem_aliquota.join(', ')} sem alíquota de DIFAL para ${t.resumo.uf} no Celta. Peça ao fiscal o cadastro e importe de novo: o orçamento é recalculado com o DIFAL.`,
      );
    }
    const itens = o.itens.map((i, k) => ({ item: Number(i.item), difal: t.itens[k].difal, difal_pct: t.itens[k].difal_pct }));
    this.logger.log(`Orçamento ${o.numero}: DIFAL recalculado na importação (alíquota cadastrada no Celta), ${o.difal} -> ${t.difal}.`);
    return this.db.atualizarDifal(o.id, itens, t.difal);
  }

  async importarCelta(id: string) {
    const lido = await this.obter(id);
    if (lido.celta_orcamento) return { orcamento: lido, celta_orcamento: lido.celta_orcamento, repetido: true };
    if (lido.status !== 'FECHADO') throw new BadRequestException('Só orçamento fechado vai ao Celta.');
    if (!lido.rep_codigo) throw new BadRequestException('Orçamento sem vendedor não pode ir ao Celta.');
    const o = await this.difalPendente(lido);
    // piso da bolsa de hoje: a observação diz quanto o orçamento se compensou contra ele
    const piso = await this.pisoVigente(mesComissional()).then((x) => x.piso).catch(() => this.parametros().bolsa_piso);
    let corpo;
    try {
      corpo = corpoParaCelta({ ...o, piso_bolsa: piso }, this.parametros().celta_tributacao);
    } catch (e) {
      throw new BadRequestException((e as Error).message);
    }
    const comprovante = await this.comprovanteParaCelta(o, corpo);
    if (comprovante) corpo = { ...corpo, comprovante };
    const r = await this.celta.criar(o.empresa, corpo, chaveIdempotencia(o));
    const salvo = await this.db.atualizar(id, {
      celta_orcamento: r.orcamento,
      celta_importado_em: new Date(),
      desfecho_ref: o.desfecho_ref || String(r.orcamento),
    });
    this.logger.log(`Orçamento ${o.numero} importado no Celta como ${r.orcamento}${r.repetido ? ' (repetido)' : ''}.`);
    return { orcamento: salvo, celta_orcamento: r.orcamento, repetido: r.repetido };
  }

  /**
   * Compara o orçamento importado (nº do Celta) com o condicional e a intranet.
   * Tudo batendo (quantidade_sku, quantidade_unitaria, valor e ok) → comparado = true;
   * senão comparado = false e o vendedor fica com orcamentoBloqueado = true.
   * Devolve o comparativo como veio da api-vendas-service.
   */
  async comparar(id: string) {
    const o = await this.obter(id);
    if (!o.celta_orcamento) throw new BadRequestException('Orçamento ainda não foi importado no Celta.');
    const lista = await this.celta.comparativo(o.celta_orcamento);
    const veredito = this.vereditoComparativo(lista, o.empresa);
    // Sem condicional vinculado não há o que comparar: não marca nem bloqueia ninguém.
    if (veredito === 'SEM_CONDICIONAL') return lista;
    const bateu = veredito === 'OK';
    const liberado = o.liberadogerencia === true;
    await this.db.gravarComparacao(id, bateu, o.rep_codigo, liberado);
    if (!bateu && !liberado) {
      this.logger.warn(`Orçamento ${o.numero} (Celta ${o.celta_orcamento}) divergiu no comparativo; vendedor ${o.rep_codigo ?? '-'} bloqueado.`);
      this.avisos.orcamentoBloqueado(o, this.diferencas(lista, o.empresa));
    }
    return lista;
  }

  /**
   * Trava de orçamento NOVO para a tela: `orcamentoBloqueado` do cadastro é só o
   * gatilho; quem decide é `liberadogerencia` dos orçamentos divergentes do rep.
   */
  trava(rep_codigo: number) {
    return this.db.travaDoRep(rep_codigo);
  }
 
  /**
   * Lê o comparativo do Celta (uma linha por empresa; vale a da empresa do orçamento).
   *  - nenhuma linha com `condicional` → SEM_CONDICIONAL (não fazer NADA);
   *  - quantidade_sku, quantidade_unitaria, valor e ok todos true → OK;
   *  - qualquer um false → DIVERGENTE.
   */
  private vereditoComparativo(lista: ComparativoCelta[], empresa: number): 'SEM_CONDICIONAL' | 'OK' | 'DIVERGENTE' {
    const alvo = this.comparadas(lista, empresa);
    if (!alvo.length) return 'SEM_CONDICIONAL';
    const bateu = alvo.every((c) => c.quantidade_sku === true && c.quantidade_unitaria === true && c.valor === true && c.ok === true);
    return bateu ? 'OK' : 'DIVERGENTE';
  }

  /** Linhas do comparativo que valem para o orçamento: a da empresa dele, com condicional. */
  private comparadas(lista: ComparativoCelta[], empresa: number) {
    const daEmpresa = lista.filter((c) => c.empresa === empresa);
    return (daEmpresa.length ? daEmpresa : lista).filter((c) => c.condicional != null);
  }

  /** O que não bateu, em texto, para o aviso da gerência não ter de abrir o comparativo. */
  private diferencas(lista: ComparativoCelta[], empresa: number): string {
    return this.comparadas(lista, empresa).map((c) => diferencasComparativo(c as LinhaComparativo)).join('\n');
  }

  /**
   * Cron do comparativo (30 em 30 s): para cada orçamento com nº do Celta e
   * comparado = false, consulta API_VENDAS_URL/comparativo/:orcamentoCelta.
   *  - condicional null → nada (tenta de novo no próximo ciclo);
   *  - tudo true → comparado = true (sai da fila);
   *  - algum false → orcamentoBloqueado = true no usuário do vendas_rep_codigo.
   * O aviso modal para a gestão só sai quando o bloqueio MUDA de estado: divergência
   * que continua não gera aviso a cada ciclo; se a gestão liberar sem corrigir no
   * Celta, o próximo ciclo bloqueia de novo e avisa uma vez.
   * Falha num orçamento (Celta fora, 404) não derruba os demais.
   */
  async compararPendentes() {
    const r = { avaliados: 0, sem_condicional: 0, comparados: 0, divergentes: 0, bloqueios: 0, falhas: 0 };
    if (!this.celta.configurado()) return r;
    const pendentes = await this.db.pendentesComparacao();
    for (const o of pendentes) {
      if (o.celta_orcamento == null) continue;
      r.avaliados++;
      try {
        const lista = await this.celta.comparativo(o.celta_orcamento);
        const veredito = this.vereditoComparativo(lista, o.empresa);
        if (veredito === 'SEM_CONDICIONAL') {
          r.sem_condicional++;
        } else if (veredito === 'OK') {
          await this.db.marcarComparado(o.id);
          r.comparados++;
          this.logger.log(`Comparativo: orçamento ${o.numero} (Celta ${o.celta_orcamento}) bateu — comparado = true.`);
        } else {
          r.divergentes++;
          // Liberado pela gerência: segue na fila (vira comparado quando o Celta for
          // corrigido), mas não bloqueia o vendedor de novo.
          if (o.liberadogerencia === true) continue;
          // A marca no orçamento é o que trava a criação até a gerência liberar.
          await this.db.marcarDivergente(o.id);
          if (o.rep_codigo == null) continue;
          const mudou = await this.db.bloquearRep(o.rep_codigo);
          if (mudou > 0) {
            r.bloqueios++;
            this.logger.warn(`Comparativo: orçamento ${o.numero} (Celta ${o.celta_orcamento}) divergiu; vendedor ${o.rep_codigo} bloqueado.`);
            this.avisos.orcamentoBloqueado(o, this.diferencas(lista, o.empresa));
          }
        }
      } catch (e) {
        r.falhas++;
        this.logger.warn(`Comparativo do orçamento ${o.numero} (Celta ${o.celta_orcamento}) não pôde ser avaliado: ${(e as Error).message}`);
      }
    }
    return r;
  }

  /** Reabre um FECHADO que ainda não foi ao Celta: volta a ENVIADO (ou RASCUNHO se nunca foi enviado) e limpa o desfecho e o retorno. */
  async reabrir(id: string) {
    const o = await this.obter(id);
    if (o.status !== 'FECHADO') throw new BadRequestException(`Orçamento ${o.status} não pode ser reaberto.`);
    if (o.celta_orcamento) throw new BadRequestException(`Orçamento já importado no Celta (nº ${o.celta_orcamento}) não pode ser reaberto.`);
    return this.db.atualizar(id, {
      status: o.enviado_em ? 'ENVIADO' : 'RASCUNHO',
      desfecho_em: null,
      desfecho_motivo: null,
      desfecho_ref: null,
      piso_bolsa: null,
      bolsa_orcamento: null,
      retorno_em: null,
    });
  }

  /** `quem`: x-user-id e se a chamada veio pelo proxy da intranet (exigidos só para desfazer a unificação). */
  async cancelar(id: string, quem: { usuario?: string; proxy: boolean } = { proxy: false }) {
    const o = await this.obter(id);
    if (['FECHADO', 'PERDIDO', 'SUBSTITUIDO'].includes(o.status)) throw new BadRequestException(`Orçamento ${o.status} não pode ser cancelado.`);
    // Desfazer a unificação: cancelar o unificado ainda em rascunho e nunca enviado (marca sem fixado_em)
    // devolve os anteriores ao status de antes. Só o dono do unificado ou a gestão.
    const desfaz = o.status === 'RASCUNHO' && o.unificado_de.length > 0;
    if (desfaz) {
      const u = quem.proxy ? await this.db.usuarioPorRef(quem.usuario) : null;
      if (!u) throw new ForbiddenException('Usuário não identificado: entre de novo na intranet e tente outra vez.');
      const dono = (u.vendas_rep_codigo != null && u.vendas_rep_codigo === o.rep_codigo) || o.usuario_id === u.id;
      if (!dono && !ehGestaoVendas(u)) throw new ForbiddenException('Só quem unificou (ou a gestão) cancela este orçamento.');
    }
    if (o.status === 'APROVACAO') this.avisos.aprovacaoEncerrada(id);
    if (o.status === 'ADIADO') this.avisos.retornoEncerrado(id);
    if (desfaz) await this.restaurarSubstituidos({ substituto_id: id, origem: 'BOTAO', fixado_em: null });
    return this.db.atualizar(id, { status: 'CANCELADO', retorno_em: null });
  }

  /** Marca substituídos (botão Unificar ou rotina) e encerra os avisos de quem saiu de ADIADO ou APROVACAO. */
  async marcarSubstituidos(marcas: MarcaSubstituido[], origem: 'BOTAO' | 'ROTINA') {
    await this.db.marcarSubstituidos(marcas, origem);
    for (const m of marcas) {
      if (!m.orcamento_id) continue;
      if (m.status_anterior === 'ADIADO') this.avisos.retornoEncerrado(m.orcamento_id);
      if (m.status_anterior === 'APROVACAO') this.avisos.aprovacaoEncerrada(m.orcamento_id);
    }
  }

  /**
   * Botão Unificar: cria um orçamento novo (rascunho) com os itens dos escolhidos e marca os
   * escolhidos como SUBSTITUIDO por ele. O novo passa pelo `criar` (trava, régua, alçada, bolsa,
   * tributação); aprovação e promoção do portal não são herdadas. Vendedor do novo = quem clicou;
   * gestor sem código de vendedor fica com o vendedor do orçamento mais recente.
   */
  async unificar(ids: string[], usuarioRef: string | undefined) {
    const u = await this.db.usuarioPorRef(usuarioRef);
    if (!u) throw new ForbiddenException('Usuário não identificado: entre de novo na intranet e tente outra vez.');
    const orcs = await Promise.all([...new Set(ids)].map((id) => this.obter(id)));
    const erro = erroUnificar(orcs, { gestao: ehGestaoVendas(u), rep: u.vendas_rep_codigo });
    if (erro) throw new BadRequestException(erro);
    const { cabecalho, itens, repetidos } = montarUnificado(orcs);
    const recente = orcs.reduce((a, b) => (new Date(b.created_at) > new Date(a.created_at) ? b : a));
    const rep = u.vendas_rep_codigo ?? recente.rep_codigo;
    if (rep == null) throw new BadRequestException('Orçamento sem vendedor: não dá para unificar.');
    const novo = await this.criar({ ...cabecalho, itens, rep_codigo: rep, usuario_id: u.id, usuario_nome: u.nome ?? undefined });
    try {
      await this.marcarSubstituidos(
        orcs.map((o) => ({ orcamento: -o.numero, orcamento_id: o.id, status_anterior: o.status, substituto: -novo.numero, substituto_id: novo.id })),
        'BOTAO',
      );
    } catch {
      // algum escolhido mudou de status entre a leitura e a marca: o novo não vale
      await this.db.atualizar(novo.id, { status: 'CANCELADO' });
      throw new BadRequestException('Um dos orçamentos mudou de situação. Atualize a lista e tente de novo.');
    }
    return { orcamento: await this.obter(novo.id), repetidos };
  }

  /** Desfaz marcas de substituído: o da intranet volta ao status anterior. */
  restaurarSubstituidos(where: Prisma.ven_orcamento_substituidoWhereInput) {
    return this.db.restaurarSubstituidos(where);
  }

  /**
   * Re-avalia um orçamento salvo contra o ERP de agora: saldo que sumiu, tabela
   * que mudou. Não grava — é o aviso da tela ao reabrir.
   */
  async conferir(id: string) {
    const o = await this.obter(id);
    const produtos = await this.produtosPorCodigo((o.itens ?? []).map((i) => i.pro_codigo), o.tabela_preco, o.cli_codigo, await this.promosPortalDe(id));
    const porCodigo = new Map(produtos.map((p) => [p.pro_codigo, p]));
    const avisos = (o.itens ?? []).flatMap((i) => {
      const p = porCodigo.get(i.pro_codigo);
      if (!p) return [`${i.pro_codigo}: produto não encontrado no ERP.`];
      const a: string[] = [];
      if (!p.servico && p.estoque_disponivel < i.quantidade) a.push(`${i.pro_codigo} ${i.descricao}: saldo ${p.estoque_disponivel} < ${i.quantidade} orçados.`);
      if (Math.abs(p.preco_tabela - i.preco_tabela) > 0.005) a.push(`${i.pro_codigo} ${i.descricao}: tabela mudou de ${i.preco_tabela.toFixed(2)} para ${p.preco_tabela.toFixed(2)}.`);
      return a;
    });
    const orcamento: typeof o & { analise_pacote?: AnalisePacote } = o;
    if (o.status === 'APROVACAO') orcamento.analise_pacote = await this.analisarAprovacao(o, porCodigo);
    return { orcamento, produtos, avisos };
  }

  /**
   * Análise da aprovação (ver `analise.ts`): preenche `analise` em cada produto e devolve o
   * pacote. Só os itens abaixo do mínimo ou acima da alçada consultam BI, chegadas e similares;
   * BI fora → Curva cinza, nunca quebra o conferir.
   */
  private async analisarAprovacao(o: Awaited<ReturnType<OrcamentoService['obter']>>, porCodigo: Map<number, ProdutoOrcamento>): Promise<AnalisePacote> {
    const itens = o.itens ?? [];
    const qtdPor = new Map<number, number>();
    // Uma linha por produto: a que dispara o gate e, entre elas, a de menor preço.
    const linhaPor = new Map<number, (typeof itens)[number]>();
    for (const i of itens) {
      qtdPor.set(i.pro_codigo, (qtdPor.get(i.pro_codigo) ?? 0) + i.quantidade);
      const l = linhaPor.get(i.pro_codigo);
      const fora = foraDaRegua(i);
      if (!l || (fora && !foraDaRegua(l)) || (fora === foraDaRegua(l) && i.preco_unit < l.preco_unit)) linhaPor.set(i.pro_codigo, i);
    }
    const codigos = [...linhaPor.values()].filter(foraDaRegua).map((l) => l.pro_codigo);

    // Fontes auxiliares em UMA consulta cada e com .catch: a análise é um extra do conferir e
    // nunca pode impedir o gerente de abrir o orçamento. Similares via gruposDe (lote) em vez de
    // um equivalentes() por código — 40 itens fora da régua eram 40 CTEs paralelas no pool do Prisma.
    const [canal, chegadas, grupos, piso, servicos] = await Promise.all([
      codigos.length ? this.bi.precoMedioCanal90d(codigos).catch(() => new Map<number, PrecoCanal90d>()) : new Map<number, PrecoCanal90d>(),
      codigos.length ? this.db.chegadasPrevistas(codigos).catch(() => []) : [],
      codigos.length ? this.db.gruposDe(codigos).catch(() => []) : [],
      this.pisoVigente(mesComissional()),
      this.servicosDoErp(),
    ]);
    const membros = new Map<string, number[]>();
    for (const g of grupos) membros.set(g.chave, [...(membros.get(g.chave) ?? []), g.pro_codigo]);
    const chaveDe = new Map(grupos.map((g) => [g.pro_codigo, g.chave] as const));
    const similares = codigos.map((c) => [c, (membros.get(chaveDe.get(c) ?? '') ?? []).filter((x) => x !== c)] as const);
    const chegadaPor = new Map<number, { qtd: number; data: string }>();
    for (const c of chegadas) if (!chegadaPor.has(c.pro_codigo)) chegadaPor.set(c.pro_codigo, { qtd: c.quantidade, data: c.data });

    // Similar inativo não é lançável; o saldo desconta o que o próprio orçamento já pega dele.
    const uniao = [...new Set(similares.flatMap(([, eq]) => eq))];
    const [erpSim, giroSim] = uniao.length ? await Promise.all([this.erp.produtosPorCodigo(uniao), this.db.giro(uniao)]) : [[], new Map<number, GiroItem>()];
    const candidato = new Map<number, CandidatoEquivalente>(erpSim.filter((p) => p.INATIVO !== 'S').map((p) => {
      const g = giroSim.get(p.PRO_CODIGO);
      return [p.PRO_CODIGO, { pro_codigo: p.PRO_CODIGO, descricao: p.PRO_DESCRICAO ?? null, saldo: p.ESTOQUE_DISPONIVEL - (qtdPor.get(p.PRO_CODIGO) ?? 0), curva: g?.curva_abc ?? null, min: g?.estoque_min_sugerido ?? null }];
    }));
    const similaresPor = new Map(similares.map(([c, eq]) => [c, eq.flatMap((x) => candidato.get(x) ?? [])]));

    for (const p of porCodigo.values()) {
      const l = linhaPor.get(p.pro_codigo);
      p.analise = l
        ? analisarItem({
            preco_unit: l.preco_unit, preco_minimo: l.preco_minimo, acima_alcada: l.acima_alcada,
            quantidade: qtdPor.get(p.pro_codigo) ?? 0,
            custo_ref: l.custo_ref, markup_regua: l.markup_regua,
            estoque_disponivel: p.estoque_disponivel,
            giro: p.giro,
            canal: canal.get(p.pro_codigo) ?? null,
            chegada: chegadaPor.get(p.pro_codigo) ?? null,
            equivalentes: similaresPor.get(p.pro_codigo) ?? [],
          })
        : null;
    }
    return analisarPacote(
      itens,
      [...porCodigo.values()].map((p) => p.analise),
      { piso: piso.piso, linha: piso.linha, piso_item: this.parametros().piso_item },
      new Set(servicos),
    );
  }

  private async pendenciasDe(o: { itens?: any[]; tabela_preco: string | null; cli_codigo: number }) {
    const itens = (o.itens ?? []) as Array<{ pro_codigo: number; descricao: string | null; quantidade: number; qtd_encomenda?: number | null }>;
    if (!itens.length) return [];
    const produtos = await this.produtosPorCodigo(itens.map((i) => i.pro_codigo), o.tabela_preco, o.cli_codigo);
    const { saldoPor } = await this.saldoComLiberacao(itens.map((i) => i.pro_codigo), produtos);
    return pendenciasSaldo(itens, saldoPor);
  }

  /** Itens sem saldo para a parte a entregar agora (saldo relido do ERP). O que trava o concluir. */
  async saldo(id: string) {
    const o = await this.obter(id);
    return { orcamento_id: id, pendencias: await this.pendenciasDe(o) };
  }

  /**
   * Decisão do vendedor sobre cada item sem saldo: venda perdida (registra e
   * tira a diferença), encomenda (fica no orçamento marcada) ou retirar. Depois
   * regrava o orçamento pelo caminho normal (preços, alçada e bolsa recalculados).
   * Se não sobrar item, não regrava: a tela registra o orçamento como perdido.
   */
  async decidirSaldo(id: string, dto: DecisaoSaldoDto) {
    const o = await this.obter(id);
    if (!STATUS_EDITAVEL.has(o.status)) throw new BadRequestException(`Orçamento ${o.status} não pode ser alterado.`);
    if (o.rep_codigo == null) throw new BadRequestException('Orçamento sem vendedor.');
    const itens = (o.itens ?? []) as Array<{
      pro_codigo: number; descricao: string | null; quantidade: number; qtd_encomenda?: number | null;
      desc_pct: number; preco_tabela: number; preco_unit: number; substituto_de: number | null; observacao: string | null; fora_promocao?: boolean; pedir_ajuste?: boolean;
      preco_base?: number | null; desc_base_pct?: number | null;
    }>;
    const produtos = await this.produtosPorCodigo(itens.map((i) => i.pro_codigo), o.tabela_preco, o.cli_codigo);
    const { saldoPor } = await this.saldoComLiberacao(itens.map((i) => i.pro_codigo), produtos);
    const r = aplicarDecisoes(itens, saldoPor, dto.decisoes);
    if (r.sem_decisao.length) throw new BadRequestException(`Falta decidir o que fazer com: ${r.sem_decisao.join(', ')}.`);
    // Similar com saldo: a tela informa qual era; venda perdida só com justificativa escrita.
    const porCodigo = new Map(dto.decisoes.map((d) => [d.pro_codigo, d]));
    const semJustificativa = r.venda_perdida.filter((v) => porCodigo.get(v.pro_codigo)?.similar_disponivel && !porCodigo.get(v.pro_codigo)?.justificativa?.trim());
    if (semJustificativa.length) {
      throw new BadRequestException(`Há similar com saldo para ${semJustificativa.map((v) => v.pro_codigo).join(', ')}: justifique a venda perdida.`);
    }
    if (r.venda_perdida.length) {
      await this.db.registrarVendaPerdida(
        o,
        r.venda_perdida.map((v) => ({ ...v, similar_disponivel: porCodigo.get(v.pro_codigo)?.similar_disponivel ?? null, justificativa: porCodigo.get(v.pro_codigo)?.justificativa?.trim() || null })),
        dto,
      );
    }
    if (!r.itens.length) return { orcamento: o, sem_itens: true, venda_perdida: r.venda_perdida.length };
    const salvo = await this.atualizar(id, {
      cli_codigo: o.cli_codigo,
      rep_codigo: o.rep_codigo,
      rep_nome: o.rep_nome ?? undefined,
      observacao: o.observacao ?? undefined,
      usuario_id: dto.usuario_id ?? o.usuario_id ?? undefined,
      usuario_nome: dto.usuario_nome ?? o.usuario_nome ?? undefined,
      itens: r.itens.map((i) => ({
        pro_codigo: i.pro_codigo,
        quantidade: i.quantidade,
        desc_pct: i.desc_pct,
        // com tabela o preço renasce do desconto; o acréscimo (unitário acima da tabela) e o
        // preço da linha com base acima da tabela são mantidos
        preco_unit: i.preco_tabela > 0 && i.preco_unit <= i.preco_tabela && !(Number(i.preco_base ?? 0) > 0) ? undefined : i.preco_unit,
        preco_base: i.preco_base ?? undefined,
        desc_base_pct: i.desc_base_pct ?? undefined,
        substituto_de: i.substituto_de ?? undefined,
        observacao: i.observacao ?? undefined,
        qtd_encomenda: i.qtd_encomenda ?? 0,
        fora_promocao: !!i.fora_promocao,
        pedir_ajuste: !!i.pedir_ajuste,
      })),
    });
    return { orcamento: salvo, sem_itens: false, venda_perdida: r.venda_perdida.length };
  }
}

/** Desconto em fração (4 casas) de `desconto` sobre `subtotal`. */
const pctDe = (desconto: number, subtotal: number) => (subtotal > 0 ? Math.round((desconto / subtotal) * 10000) / 10000 : 0);

/** Dia (AAAA-MM-DD) em America/Cuiaba, UTC−4 fixo — o dia de negócio do ERP. */
const diaCuiaba = (d: Date) => new Date(d.getTime() - 4 * 3_600_000).toISOString().slice(0, 10);

/** AAAA-MM-DD de calendário válido, senão null. */
function diaValido(v: string | undefined): string | null {
  const s = String(v ?? '').replace(/#.*$/, '').replace(/["']/g, '').trim();
  const t = /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN;
  return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? s : null;
}

/** Data (meia-noite local) cai no mês comissional (ano, mes). */
const mesmoMes = (d: Date, m: { ano: number; mes: number }) => {
  const x = mesComissional(d);
  return x.ano === m.ano && x.mes === m.mes;
};

/**
 * R$ da linha na bolsa, a mesma conta do saldo: total − custo da bolsa × piso × qtd, com a metade
 * da promoção que a empresa absorve. Sem custo a linha é neutra (0).
 */
function negativoDaLinha(i: { total: number; quantidade: number; preco_unit: number; custo_ref: number | null; promocao_codigo: number | null; fora_promocao: boolean; oferta_tipo?: string | null }, piso: number) {
  const custo = i.custo_ref ?? 0;
  if (!(custo > 0)) return 0;
  if (!i.fora_promocao && foraDaBolsa(i.oferta_tipo)) return 0; // liquidação/campanha: fora da bolsa
  const promo = i.promocao_codigo != null && !i.fora_promocao ? absorcaoPromocao(i.preco_unit, custo, piso, i.quantidade) : 0;
  return round2(i.total - custo * piso * i.quantidade + promo);
}

/** Itens com pedido de ajuste da bolsa ainda sem ajuste (`resolvido` = linha que está sendo ajustada agora). */
function ajustesPendentes(o: { itens?: Array<{ pro_codigo: number; pedir_ajuste: boolean }>; ajustes_bolsa?: Array<{ pro_codigo: number }> }, resolvido?: number) {
  const feitos = new Set((o.ajustes_bolsa ?? []).map((a) => a.pro_codigo));
  if (resolvido != null) feitos.add(resolvido);
  return (o.itens ?? []).filter((i) => i.pedir_ajuste && !feitos.has(i.pro_codigo)).length;
}

function paraCasar(
  a: { id: string; pro_codigo: number; cli_codigo: number; rep_codigo: number | null; quantidade: number; assumido_unit: number; preco_unit: number; celta_importado_em: Date | null },
  nfs: Pick<AjusteParaCasar, 'nf_orcamento' | 'nfs_condicional'>,
): AjusteParaCasar {
  return {
    id: a.id, pro_codigo: a.pro_codigo, cli_codigo: a.cli_codigo, rep_codigo: a.rep_codigo ?? 0,
    quantidade: a.quantidade, assumido_unit: a.assumido_unit, preco_unit: a.preco_unit,
    importado_em: a.celta_importado_em, ...nfs,
  };
}

/**
 * Linha de aviso do papel para a parte sem saldo: coberta pelo que aguarda liberação
 * (nota lançada, peça em conferência) ou simplesmente sem estoque. Produto que sumiu do ERP conta como zero.
 */
function faltaSaldo(aEntregar: number, disponivel: number | undefined, aguardando: number): Pick<PdfItem, 'falta_saldo' | 'saldo_situacao'> {
  const falta = Math.max(0, aEntregar - Math.max(0, disponivel ?? 0));
  if (falta <= 0) return { falta_saldo: 0, saldo_situacao: null };
  return { falta_saldo: falta, saldo_situacao: aguardando >= falta ? 'AGUARDANDO' : 'INDISPONIVEL' };
}

/** Data em dd/mm/aaaa a partir de Date ou 'aaaa-mm-dd…'; null quando vazia. */
function dmy(v: Date | string | null | undefined): string | null {
  if (!v) return null;
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
  const [a, m, d] = s.split('-');
  return a && m && d ? `${d}/${m}/${a}` : null;
}

/** Subtipo fiscal '09' = serviço (o ERP grava com zero à esquerda; '9' também vale). */
const ehServico = (subtipo: string | null | undefined) => String(subtipo ?? '').trim().replace(/^0+/, '') === '9';

/** Mesmo vocabulário da tela: nada de "tabela 2" para o cliente. */
function nomeTabelaCliente(t: string | null | undefined): string | null {
  const v = (t ?? '').trim();
  if (v === '2') return 'Cliente atacado especial';
  if (v === '5') return 'Cliente atacado';
  if (v === '1' || v === '') return v ? 'Cliente varejo' : null;
  return `Tabela ${v}`;
}

/**
 * Preço de referência da sobra na compra de oportunidade: o do cliente de tabela 2.
 * Produto sem preço no atacado o vendedor vende a varejo — a sobra é calculada nele.
 */
function precoOportunidade(p: ProdutoErp) {
  return precoDaTabela(p as unknown as Record<string, unknown>, '2');
}

export { comPromosDoPortal, PROMOCAO_OFERTA, PROMOCAO_PORTAL, type PromosPortal } from './promocao-portal';

/** Avaliação de preço fechado (promoção ou nível da oferta): sem desconto, o mínimo é o próprio preço. */
function avaliacaoFechada(av: Avaliacao, preco: number, motivo: string): Avaliacao {
  return {
    ...av,
    desc_max_pct: 0,
    desc_max_efetivo_pct: 0,
    preco_minimo: preco,
    fracao_volume: 0,
    escala_volume: av.escala_volume.map((d) => ({ ...d, desc_max_pct: 0, desc_max_efetivo_pct: 0, preco_minimo: preco })),
    motivo,
  };
}
