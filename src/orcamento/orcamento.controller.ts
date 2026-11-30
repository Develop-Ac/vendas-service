import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
  UsePipes,
  ValidationPipe,
} from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { OrcamentoService } from './orcamento.service';
import { SoPeloProxy, veioPeloProxy } from '../common/so-pelo-proxy.guard';
import { ProdutosDiaService } from './produtos-dia.service';
import {
  AcaoOrcamentoDto,
  AjusteBolsaDto,
  AlterarOportunidadeDto,
  DecisaoSaldoDto,
  RegistrarOportunidadeDto,
  EntregueOrcamentoDto,
  DesfechoOrcamentoDto,
  DevolverOrcamentoDto,
  ExcecaoReguaDto,
  SalvarOrcamentoDto,
  TributacaoDto,
  UnificarOrcamentosDto,
  VendaPerdidaPesquisaDto,
  RegenerarProdutosDiaDto,
} from './dto/orcamento.dto';

const toNum = (v?: string) => (v == null || v === '' ? undefined : Number(v));
const FLAGS_LISTA = ['SEM_CELTA', 'ACIMA_ALCADA', 'AGUARDANDO', 'RETORNO_HOJE'] as const;

/* =============================================================================
   ORÇAMENTO DO ATACADO — rotas.
   -----------------------------------------------------------------------------
   As rotas fixas (regua, clientes, produtos, vendedor, relacionados) vêm ANTES
   de `:id`, senão o Nest casa "produtos" como id de orçamento.
   ============================================================================= */

@ApiTags('Orçamento do Atacado')
@Controller('orcamento')
@UsePipes(new ValidationPipe({ transform: true, whitelist: true }))
export class OrcamentoController {
  constructor(
    private readonly service: OrcamentoService,
    private readonly produtosDia: ProdutosDiaService,
  ) {}

  /* ------------------------------------------------------------- régua */

  @Get('regua')
  @ApiOperation({ summary: 'Régua v3 vigente (classe × faixa), limites de faixa e parâmetros da bolsa.' })
  regua() {
    return this.service.regua();
  }

  @Get('regua/excecoes')
  @ApiOperation({ summary: 'Itens fora da régua (lançamento/exclusivo e oportunidade).' })
  excecoes() {
    return this.service.listarExcecoes();
  }

  @Put('regua/excecoes/:pro_codigo')
  @ApiOperation({ summary: 'Cria/atualiza/remove a exceção de um item.' })
  salvarExcecao(@Param('pro_codigo', ParseIntPipe) pro: number, @Body() dto: ExcecaoReguaDto) {
    return this.service.salvarExcecao(pro, dto);
  }

  /* ------------------------------------------------- compra de oportunidade */

  @Get('oportunidade/nota')
  @ApiOperation({ summary: 'Nota de compra (NF-e lançada na empresa 1) com os itens, custo, tabela 2 e sobra — pelo número (+ fornecedor) ou pela chave.' })
  @ApiQuery({ name: 'numero', required: false })
  @ApiQuery({ name: 'fornecedor', required: false })
  @ApiQuery({ name: 'chave', required: false })
  notaCompra(@Query('numero') numero?: string, @Query('fornecedor') fornecedor?: string, @Query('chave') chave?: string) {
    return this.service.notaCompra({ numero: toNum(numero), fornecedor: toNum(fornecedor), chave: chave?.trim() || undefined });
  }

  @Get('oportunidade')
  @ApiOperation({ summary: 'Lotes de compra de oportunidade registrados (vigentes primeiro), com vendidas e restantes.' })
  oportunidades() {
    return this.service.listarOportunidades();
  }

  @Post('oportunidade')
  @ApiOperation({ summary: 'Registra os itens de uma nota de compra com a parte da sobra que fica com o vendedor.' })
  registrarOportunidades(@Body() dto: RegistrarOportunidadeDto) {
    return this.service.registrarOportunidades(dto);
  }

  @Put('oportunidade/:id')
  @ApiOperation({ summary: 'Muda a parte do vendedor de um lote aberto, ou encerra.' })
  alterarOportunidade(@Param('id', ParseIntPipe) id: number, @Body() dto: AlterarOportunidadeDto) {
    return this.service.alterarOportunidade(id, dto);
  }

  /* ----------------------------------------------------- produtos do dia */

  @Get('produtos-dia')
  @ApiOperation({ summary: 'Produtos do dia para o supervisor do atacado: lotes de oportunidade ordenados por bolsa × demanda esperada, com os clientes devidos; e os lotes de fora por estoque.' })
  @ApiQuery({ name: 'data', required: false, description: 'YYYY-MM-DD (padrão hoje, Cuiabá)' })
  produtosDoDia(@Query('data') data?: string) {
    if (data && !/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new BadRequestException('data: YYYY-MM-DD');
    return this.produtosDia.listar(data);
  }

  @Get('produtos-dia/datas')
  @ApiOperation({ summary: 'Dias com lista de produtos do dia gerada (mais recente primeiro).' })
  produtosDoDiaDatas() {
    return this.produtosDia.datas();
  }

  @Post('produtos-dia/regenerar')
  @ApiOperation({ summary: 'Refaz a lista de hoje (gestão): substitui a lista do dia, não duplica.' })
  produtosDoDiaRegenerar(@Body() dto: RegenerarProdutosDiaDto) {
    return this.produtosDia.regenerar(dto.gerado_por?.trim() || null);
  }

  @Post('venda-perdida')
  @ApiOperation({ summary: 'Venda perdida pela pesquisa (F7): item sem saldo, quantidade 1, sem precisar do orçamento; similar com saldo exige justificativa.' })
  vendaPerdidaPesquisa(@Body() dto: VendaPerdidaPesquisaDto) {
    return this.service.vendaPerdidaPesquisa(dto);
  }

  @Get('vendedores')
  @ApiOperation({ summary: 'Vendedores do atacado: representantes ativos da comissão com local de venda ATACADO.' })
  vendedores() {
    return this.service.vendedores();
  }

  @Get('pagamento')
  @ApiOperation({ summary: 'Condições (de venda, ativas) e formas de pagamento (ativas) do Celta para os seletores do orçamento.' })
  pagamento() {
    return this.service.pagamento();
  }

  /* ----------------------------------------------------------- clientes */

  @Get('clientes')
  @ApiOperation({
    summary: 'Busca de cliente (código, CNPJ/CPF ou nome) — forma antiga: só o array. Prefira /clientes/busca.',
    description: 'Mesma ordem de /clientes/busca (canal 2/5 → compras 12 m → nome), até 20; sem a flag de corte.',
  })
  @ApiQuery({ name: 'q', required: true })
  @ApiQuery({ name: 'todos', required: false, description: '0 = só atacado (tabela 2/5). Padrão: base inteira.' })
  async clientes(@Query('q') q: string, @Query('todos') todos?: string) {
    return (await this.service.buscarClientes(q ?? '', !(todos === '0' || todos === 'false'))).clientes;
  }

  @Get('clientes/busca')
  @ApiOperation({
    summary: 'Busca de cliente com a flag de corte: { clientes, truncado, limite }.',
    description:
      'Ordem: clientes do atacado (tabela 2/5) primeiro, depois venda líquida dos últimos 12 meses (BI), depois nome. ' +
      'O ERP devolve até 60 candidatos (com `todos`, o atacado é buscado à parte e entra inteiro); a lista é cortada em `limite` (20). ' +
      '`truncado` = ficou gente de fora — a tela pede para refinar. `compras_12m` acompanha cada cliente.',
  })
  @ApiQuery({ name: 'q', required: true })
  @ApiQuery({ name: 'todos', required: false, description: '0 = só atacado (tabela 2/5). Padrão: base inteira.' })
  clientesBusca(@Query('q') q: string, @Query('todos') todos?: string) {
    return this.service.buscarClientes(q ?? '', !(todos === '0' || todos === 'false'));
  }

  @Get('clientes/:cli')
  @ApiOperation({ summary: 'Cabeçalho do cliente: cadastro ao vivo + crédito em aberto + histórico.' })
  cliente(@Param('cli', ParseIntPipe) cli: number) {
    return this.service.cliente(cli);
  }

  /* ----------------------------------------------------------- vendedor */

  @Get('vendedor/:rep/bolsa/cliente/:cli')
  @ApiOperation({ summary: 'Bolsa que o cliente gerou para o vendedor, mês a mês, nos meses comissionais fechados (piso de hoje).' })
  @ApiQuery({ name: 'meses', required: false, description: 'Quantos meses fechados (1 a 12; padrão 6)' })
  bolsaCliente(
    @Param('rep', ParseIntPipe) rep: number,
    @Param('cli', ParseIntPipe) cli: number,
    @Query('meses') meses?: string,
  ) {
    return this.service.bolsaCliente(rep, cli, toNum(meses) ?? 6);
  }

  @Get('vendedor/:rep/bolsa/extrato')
  @ApiOperation({ summary: 'Extrato da bolsa por NF num dos últimos 6 meses comissionais (padrão: o atual), com o orçamento casado a cada linha e a conferência com o card.' })
  @ApiQuery({ name: 'ano', required: false })
  @ApiQuery({ name: 'mes', required: false })
  extratoBolsa(@Param('rep', ParseIntPipe) rep: number, @Query('ano') ano?: string, @Query('mes') mes?: string) {
    return this.service.extratoBolsa(rep, toNum(ano), toNum(mes));
  }

  @Get('vendedor/:rep/bolsa')
  @ApiOperation({ summary: 'Bolsa de desconto do vendedor no mês comissional: receita − custo × piso (+ projeção com o orçamento).' })
  @ApiQuery({ name: 'total', required: false, description: 'Total líquido do orçamento em edição' })
  @ApiQuery({ name: 'desconto', required: false, description: 'Desconto total do orçamento em edição' })
  @ApiQuery({ name: 'custo', required: false, description: 'Custo (reposição × qtd) dos itens com custo' })
  @ApiQuery({ name: 'sem_custo', required: false, description: 'Total dos itens SEM custo no cadastro (entram neutros)' })
  @ApiQuery({ name: 'm1a', required: false, description: 'Total líquido dos itens MIX 1 faixa A (idem m1b, m1c, m1d) — projeção da comissão' })
  @ApiQuery({ name: 'm23', required: false, description: 'Total líquido dos itens MIX 2/3 (e sem faixa) — projeção da comissão' })
  @ApiQuery({ name: 'absorvido', required: false, description: 'Promoção: o que a empresa absorve neste orçamento (metade da falta contra custo × piso nas linhas em promoção)' })
  @ApiQuery({ name: 'ajuste_orc', required: false, description: 'Ajuste da bolsa negativa: R$ que a empresa assume neste orçamento (≥ 0)' })
  @ApiQuery({ name: 'excedente_orc', required: false, description: 'Teto da bolsa por linha: Σ do que as linhas deste orçamento passam do teto (≥ 0); ignorado com a regra fora de vigência' })
  bolsa(
    @Param('rep', ParseIntPipe) rep: number,
    @Query('total') total?: string,
    @Query('desconto') desconto?: string,
    @Query('custo') custo?: string,
    @Query('sem_custo') semCusto?: string,
    @Query('m1a') m1a?: string,
    @Query('m1b') m1b?: string,
    @Query('m1c') m1c?: string,
    @Query('m1d') m1d?: string,
    @Query('m23') m23?: string,
    @Query('absorvido') absorvido?: string,
    @Query('ajuste_orc') ajusteOrc?: string,
    @Query('excedente_orc') excedenteOrc?: string,
  ) {
    const t = toNum(total);
    return this.service.bolsa(
      rep,
      t != null
        ? {
            receita: t, desconto: toNum(desconto) ?? 0, custo: toNum(custo) ?? 0, sem_custo: toNum(semCusto) ?? 0,
            m1a: toNum(m1a), m1b: toNum(m1b), m1c: toNum(m1c), m1d: toNum(m1d), m23: toNum(m23),
            absorvido: toNum(absorvido) ?? 0,
            ajuste: toNum(ajusteOrc) ?? 0,
            excedente_orc: Math.max(0, toNum(excedenteOrc) || 0),
          }
        : undefined,
    );
  }

  /* -------------------------------------------------- orçamentos do Celta */

  @Get('ativos')
  @ApiOperation({ summary: 'Orçamentos ativos do cliente: intranet em aberto + Celta dentro da validade (o "Orçar" da Estação).' })
  @ApiQuery({ name: 'cli', required: true })
  ativos(@Query('cli') cli: string) {
    const n = toNum(cli);
    if (!n) throw new BadRequestException('Informe o cliente (cli).');
    return this.service.ativos(n);
  }

  @Get('celta/:orcamento/itens')
  @ApiOperation({ summary: 'Itens de um orçamento do Celta avaliados na régua para a tabela do cliente — o "importar itens".' })
  @ApiQuery({ name: 'tabela', required: false })
  @ApiQuery({ name: 'cli', required: false })
  celtaItens(@Param('orcamento', ParseIntPipe) orcamento: number, @Query('tabela') tabela?: string, @Query('cli') cli?: string) {
    return this.service.celtaItens(orcamento, tabela ?? null, toNum(cli));
  }

  /* ----------------------------------------------------------- produtos */

  @Get('produtos')
  @ApiOperation({ summary: 'Busca de produto (código, descrição ou referência) já avaliado na régua para a tabela do cliente.' })
  @ApiQuery({ name: 'q', required: true })
  @ApiQuery({ name: 'tabela', required: false, description: 'TABELA_PRECO do cliente (2/5). Ausente = PRECO_VENDA.' })
  @ApiQuery({ name: 'cli', required: false, description: 'Cliente, para trazer o último preço pago.' })
  @ApiQuery({ name: 'limite', required: false })
  produtos(
    @Query('q') q: string,
    @Query('tabela') tabela?: string,
    @Query('cli') cli?: string,
    @Query('limite') limite?: string,
  ) {
    return this.service.buscarProdutos(q ?? '', tabela ?? null, toNum(cli), Math.min(100, toNum(limite) ?? 30));
  }

  @Get('produtos/ofertas')
  @ApiOperation({ summary: 'Só os produtos em oferta da intranet vigente para a tabela do cliente (atacado 2/5), já avaliados na régua. Fora do atacado ou com a fonte da promoção no Celta = lista vazia.' })
  @ApiQuery({ name: 'tabela', required: false, description: 'TABELA_PRECO do cliente (2/5).' })
  @ApiQuery({ name: 'cli', required: false, description: 'Cliente, para trazer o último preço pago.' })
  produtosEmOferta(@Query('tabela') tabela?: string, @Query('cli') cli?: string) {
    return this.service.produtosEmOferta(tabela ?? null, toNum(cli));
  }

  @Get('produtos/chegadas')
  @ApiOperation({
    summary: 'Previsão de chegada dos produtos em pedido de compra não entregue (itens sem saldo) — do próprio item e dos similares do grupo (`similar: true`) — e os similares que têm saldo agora (`com_saldo`).',
    description: 'Data do CT-e da carga em trânsito (rastreio SSW) quando há NF vinculada com o produto; senão, a previsão que o compras informou no pedido.',
  })
  @ApiQuery({ name: 'codigos', required: true, description: 'pro_codigo separados por vírgula' })
  chegadas(@Query('codigos') codigos: string) {
    return this.service.chegadas(String(codigos ?? '').split(',').map((c) => Number(c.trim())));
  }

  @Get('produtos/pesquisa')
  @ApiOperation({
    summary: 'Pesquisa no padrão da EST012 do Celta: campo, modo, filtros e os similares encadeados (principal + grupo).',
  })
  @ApiQuery({ name: 'q', required: true })
  @ApiQuery({ name: 'campo', required: false, enum: ['descricao', 'codigo', 'so_descricao', 'referencia', 'ref_fabricante', 'ref_fornecedor', 'codigo_barras', 'aplicacao', 'subgrupo', 'localizacao', 'todas_referencias', 'marca', 'generica'] })
  @ApiQuery({ name: 'modo', required: false, enum: ['comeca', 'contem'] })
  @ApiQuery({ name: 'estoque', required: false, description: '1 = só com saldo disponível' })
  @ApiQuery({ name: 'inativos', required: false, description: '1 = listar inativos' })
  @ApiQuery({ name: 'comercializavel', required: false, description: '1 = só comercializável' })
  @ApiQuery({ name: 'equivalentes', required: false, description: '0 = não encadear similares' })
  @ApiQuery({ name: 'tabela', required: false })
  @ApiQuery({ name: 'cli', required: false })
  pesquisa(
    @Query('q') q: string,
    @Query('campo') campo?: string,
    @Query('modo') modo?: string,
    @Query('estoque') estoque?: string,
    @Query('inativos') inativos?: string,
    @Query('comercializavel') comercializavel?: string,
    @Query('equivalentes') equivalentes?: string,
    @Query('tabela') tabela?: string,
    @Query('cli') cli?: string,
    @Query('limite') limite?: string,
  ) {
    const on = (v?: string, padrao = false) => (v == null || v === '' ? padrao : v === '1' || v === 'true');
    return this.service.pesquisar(q ?? '', tabela ?? null, toNum(cli), {
      campo: (['descricao', 'codigo', 'so_descricao', 'referencia', 'ref_fabricante', 'ref_fornecedor', 'codigo_barras', 'aplicacao', 'subgrupo', 'localizacao', 'todas_referencias', 'marca', 'generica'] as const).find((c) => c === campo) ?? 'descricao',
      modo: modo === 'contem' ? 'contem' : 'comeca',
      comEstoque: on(estoque, true),
      inativos: on(inativos, false),
      comercializavel: on(comercializavel, true),
      equivalentes: on(equivalentes, true),
      limite: Math.min(1000, toNum(limite) ?? 60), // a tela pagina de 200 em 200 ("Mostrar mais")
    });
  }

  @Get('produtos/:codigo/imagens')
  @ApiOperation({ summary: 'IDs das fotos do produto (0 = produto, 1 = veículo).' })
  imagens(@Param('codigo', ParseIntPipe) codigo: number) {
    return this.service.imagensDoProduto(codigo);
  }

  @Get('imagens/:id')
  @ApiOperation({ summary: 'Binário da foto (repasse da erp-firebird-api → CELTAAUXILIAR.FDB).' })
  async imagem(@Param('id', ParseIntPipe) id: number, @Res() res: FastifyReply) {
    const img = await this.service.imagem(id);
    res.header('Content-Type', img.contentType);
    res.header('Cache-Control', 'public, max-age=86400');
    // O helmet marca toda resposta como Cross-Origin-Resource-Policy: same-origin;
    // a intranet (outro host) carrega a foto num <img> e o navegador bloqueia
    // (ERR_BLOCKED_BY_RESPONSE.NotSameOrigin). Foto de produto pode ser pública na rede.
    res.header('Cross-Origin-Resource-Policy', 'cross-origin');
    if (img.etag) res.header('ETag', img.etag);
    return res.send(img.dados);
  }

  @Get('produtos/:codigo')
  @ApiOperation({ summary: 'Produto + equivalentes (grupo de similares) + vendem juntos. `orc` = orçamento em edição: aplica a promoção do portal B2B do item, se houver.' })
  produto(@Param('codigo', ParseIntPipe) codigo: number, @Query('tabela') tabela?: string, @Query('cli') cli?: string, @Query('orc') orc?: string) {
    return this.service.produto(codigo, tabela ?? null, toNum(cli), orc || undefined);
  }

  @Get('produtos/:codigo/equivalentes')
  equivalentes(@Param('codigo', ParseIntPipe) codigo: number, @Query('tabela') tabela?: string, @Query('cli') cli?: string) {
    return this.service.equivalentes(codigo, tabela ?? null, toNum(cli));
  }

  @Get('produtos/:codigo/relacionados')
  relacionados(@Param('codigo', ParseIntPipe) codigo: number, @Query('tabela') tabela?: string, @Query('cli') cli?: string) {
    return this.service.relacionados(codigo, tabela ?? null, toNum(cli));
  }

  @Get('sugestoes-cliente')
  @ApiOperation({ summary: 'Sugestões para o cliente (analytics do atacado), com preço da régua e saldo. `com` = códigos já na grade.' })
  sugestoesCliente(@Query('cli', ParseIntPipe) cli: number, @Query('tabela') tabela?: string, @Query('com') com?: string) {
    const naGrade = (com ?? '').split(',').map((x) => Number(x)).filter((n) => Number.isInteger(n) && n > 0);
    return this.service.sugestoesCliente(cli, tabela ?? null, naGrade);
  }

  @Post('relacionados/recalcular')
  @ApiOperation({ summary: 'Reapura os pares "vendem juntos" no BI (o cron semanal faz o mesmo).' })
  recalcular(@Query('meses') meses?: string) {
    return this.service.recalcularRelacionados(toNum(meses) ?? 12);
  }

  /* ---------------------------------------------------------- orçamento */

  @Get()
  @ApiOperation({ summary: 'Lista de orçamentos (filtros: rep, cli, status, de, ate, numero, produto, flag, page, pageSize). Filtro inválido é ignorado.' })
  @ApiQuery({ name: 'de', required: false, description: 'YYYY-MM-DD — criado a partir do dia (Cuiabá)' })
  @ApiQuery({ name: 'ate', required: false, description: 'YYYY-MM-DD — criado até o fim do dia (Cuiabá), inclusive' })
  @ApiQuery({ name: 'numero', required: false, description: 'Nº da intranet ou do Celta' })
  @ApiQuery({ name: 'produto', required: false, description: 'Só dígitos = código do produto; senão parte da descrição. Orçamentos com algum item assim.' })
  @ApiQuery({ name: 'flag', required: false, enum: [...FLAGS_LISTA] })
  @ApiQuery({ name: 'bolsaNf', required: false, description: '0 = sem a bolsa das NFs nos fechados (resposta rápida; bolsa_nf ausente)' })
  listar(
    @Query('rep') rep?: string,
    @Query('cli') cli?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('de') de?: string,
    @Query('ate') ate?: string,
    @Query('numero') numero?: string,
    @Query('produto') produto?: string,
    @Query('flag') flag?: string,
    @Query('bolsaNf') bolsaNf?: string,
  ) {
    // Filtro de lista: parâmetro malformado é ignorado (a tela segue listando), nunca vira erro.
    const dia = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : undefined);
    const num = toNum(numero);
    return this.service.listar({
      rep_codigo: toNum(rep),
      cli_codigo: toNum(cli),
      status: status || undefined,
      page: toNum(page),
      pageSize: toNum(pageSize),
      de: dia(de),
      ate: dia(ate),
      // numero e celta_orcamento são INT4: fora da faixa o Postgres recusaria a consulta
      numero: num != null && Number.isInteger(num) && num > 0 && num <= 2_147_483_647 ? num : undefined,
      produto: produto?.trim() || undefined,
      flag: FLAGS_LISTA.find((x) => x === flag),
    }, bolsaNf !== '0');
  }

  @Post()
  @ApiOperation({ summary: 'Cria o orçamento (rascunho). Preço de tabela, custo e saldo são lidos do ERP na hora.' })
  criar(@Body() dto: SalvarOrcamentoDto) {
    return this.service.criar(dto);
  }

  @Post('unificar')
  @UseGuards(SoPeloProxy)
  @ApiOperation({
    summary: 'Junta orçamentos do mesmo cliente num orçamento novo (rascunho) e marca os anteriores como SUBSTITUIDO. Quem unifica: x-user-id.',
    description: 'Produto repetido vira uma linha com quantidade e preço do mais recente (sem somar); cabeçalho do mais recente. Devolve { orcamento, repetidos }.',
  })
  unificar(@Body() dto: UnificarOrcamentosDto, @Headers('x-user-id') usuario?: string) {
    return this.service.unificar(dto.ids, usuario);
  }

  @Post('proposta')
  @ApiOperation({
    summary: 'Proposta SEM salvar: mesmo corpo do POST /orcamento; devolve texto do WhatsApp, PDF (base64) e alçada.',
    description: 'Para quem monta a proposta fora da tela e a encaminha a um vendedor. Nada é gravado.',
  })
  proposta(@Body() dto: SalvarOrcamentoDto) {
    return this.service.proposta(dto);
  }

  @Post('tributacao')
  @ApiOperation({
    summary: 'Imposto interestadual do orçamento em edição (prévia): ICMS-ST ou DIFAL por item, somados ao total ao cliente (o DIFAL vai como despesa acessória).',
    description: 'Regime pela UF e pelo indicador de IE do cliente no Celta e pela presença da venda; MVA, alíquotas e percentual do DIFAL lidos do ERP na hora. Nada é gravado — ao salvar, o serviço recalcula.',
  })
  tributacao(@Body() dto: TributacaoDto) {
    return this.service.tributacaoPrevia(dto);
  }

  @Get('trava/:rep_codigo')
  @ApiOperation({
    summary: 'Trava de orçamento NOVO do vendedor.',
    description:
      'travado = existe orçamento do rep importado no Celta, comparado = false, com divergência detectada pelo comparativo (liberadogerencia = false) e ainda não liberado pela gerência. liberadogerencia = true nunca trava.',
  })
  trava(@Param('rep_codigo', ParseIntPipe) rep_codigo: number) {
    return this.service.trava(rep_codigo);
  }

  @Post('comparar/:id')
  @ApiOperation({
    summary: 'Compara orçamento × condicional × intranet no Celta (api-vendas-service) e devolve o comparativo.',
    description: 'Tudo batendo → comparado = true. Divergência → comparado = false e o vendedor (sis_usuarios.vendas_rep_codigo = rep_codigo) fica com orcamentoBloqueado = true.',
  })
  comparar(@Param('id') id: string) {
    return this.service.comparar(id);
  }

  @Get('ajustes-bolsa')
  @ApiOperation({ summary: 'Ajustes da bolsa negativa pelo período do ajuste, com o efetivo casado com a NF e a situação.' })
  @ApiQuery({ name: 'de', required: false, description: 'YYYY-MM-DD' })
  @ApiQuery({ name: 'ate', required: false, description: 'YYYY-MM-DD (inclusive)' })
  @ApiQuery({ name: 'rep', required: false })
  @ApiQuery({ name: 'ajustador', required: false, description: 'Parte do nome de quem ajustou' })
  @ApiQuery({ name: 'motivo', required: false, enum: ['AVARIADO', 'USADO', 'EMBALAGEM', 'OUTRO'] })
  @ApiQuery({ name: 'pro', required: false })
  ajustesBolsa(
    @Query('de') de?: string,
    @Query('ate') ate?: string,
    @Query('rep') rep?: string,
    @Query('ajustador') ajustador?: string,
    @Query('motivo') motivo?: string,
    @Query('pro') pro?: string,
  ) {
    for (const d of [de, ate]) if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new BadRequestException('de/ate: YYYY-MM-DD');
    return this.service.listarAjustesBolsa({ de, ate, rep: toNum(rep), ajustador: ajustador?.trim() || undefined, motivo: motivo || undefined, pro: toNum(pro) });
  }

  /* ---------------------------------------------- fechamento mensal da bolsa */

  @Post('bolsa/fechamento')
  @ApiOperation({
    summary: 'Fecha (ou refaz) o mês comissional da bolsa: grava o fechamento de cada vendedor do atacado em ven_bolsa_mes e a reserva como saldo inicial do mês seguinte. Gestão de vendas (x-user-id).',
    description:
      'gerado = bolsa do mês (receita − custo × piso + absorvido + ajuste − excedente); saldo_final = saldo_inicial + gerado; reserva = 30% do saldo_final até R$ 3 mil (negativo: 30% sem teto); premio_base = max(0, acima_linha − reserva), sem absorvido nem ajuste (mesma conta do card); premio = taxa do atingimento da meta × premio_base. Recusa mês anterior a ORCAMENTO_BOLSA_FECHAMENTO_DESDE, mês ainda aberto e mês cujo seguinte já foi fechado.',
  })
  @ApiQuery({ name: 'ano', required: true })
  @ApiQuery({ name: 'mes', required: true, description: 'Mês comissional (26 do anterior a 25 deste), 1–12' })
  @ApiQuery({ name: 'rep', required: false, description: 'Só este vendedor; sem ele, todos os vendedores do atacado' })
  async fecharBolsa(@Query('ano') ano: string, @Query('mes') mes: string, @Query('rep') rep?: string, @Headers('x-user-id') usuario?: string) {
    const por = await this.service.gestorDaBolsa(usuario);
    return this.service.fecharMes(Number(ano), Number(mes), por, toNum(rep));
  }

  @Get('bolsa/fechamento')
  @ApiOperation({
    summary: 'Linhas do mês comissional em ven_bolsa_mes, com o nome do vendedor: saldo inicial, gerado, saldo final, reserva, meta, atingimento, taxa, base e prêmio, piso, quem e quando fechou. Leitura aberta (tela de comissões do RH).',
    description: 'Linha com fechado_em null = mês ainda aberto, só com o saldo inicial vindo do fechamento anterior.',
  })
  @ApiQuery({ name: 'ano', required: true })
  @ApiQuery({ name: 'mes', required: true, description: 'Mês comissional, 1–12' })
  @ApiQuery({ name: 'rep', required: false })
  fechamentoBolsa(@Query('ano') ano: string, @Query('mes') mes: string, @Query('rep') rep?: string) {
    return this.service.listarFechamento(Number(ano), Number(mes), toNum(rep));
  }

  @Get(':id')
  obter(@Param('id') id: string) {
    return this.service.obterComBolsa(id);
  }

  @Get(':id/conferir')
  @ApiOperation({ summary: 'Re-avalia o orçamento contra o ERP de agora (saldo, tabela) sem gravar.' })
  conferir(@Param('id') id: string) {
    return this.service.conferir(id);
  }

  @Get(':id/saldo')
  @ApiOperation({ summary: 'Itens sem saldo para a parte a entregar agora (saldo relido do ERP) — o que trava o concluir.' })
  saldo(@Param('id') id: string) {
    return this.service.saldo(id);
  }

  @Get(':id/itens')
  @ApiOperation({ summary: 'Prévia dos itens do orçamento (código, descrição, quantidade, preço, total), na ordem da grade.' })
  itens(@Param('id') id: string) {
    return this.service.itens(id);
  }

  @Post(':id/saldo/decidir')
  @ApiOperation({ summary: 'Decisão por item sem saldo: VENDA_PERDIDA (registra), ENCOMENDA (fica marcada) ou RETIRAR. Regrava o orçamento.' })
  decidirSaldo(@Param('id') id: string, @Body() dto: DecisaoSaldoDto) {
    return this.service.decidirSaldo(id, dto);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Regrava cabeçalho e itens; orçamento volta a RASCUNHO.' })
  atualizar(@Param('id') id: string, @Body() dto: SalvarOrcamentoDto) {
    return this.service.atualizar(id, dto);
  }

  @Put(':id/ajuste-bolsa/:pro_codigo')
  @ApiOperation({ summary: 'Ajusta a bolsa negativa da linha (permissão /vendas/orcamento/ajustar-bolsa; nunca no próprio orçamento). Devolve o orçamento.' })
  ajustarBolsa(@Param('id') id: string, @Param('pro_codigo', ParseIntPipe) pro: number, @Body() dto: AjusteBolsaDto) {
    return this.service.ajustarBolsa(id, pro, dto);
  }

  @Delete(':id/ajuste-bolsa/:pro_codigo')
  @ApiOperation({ summary: 'Desfaz o ajuste da bolsa da linha. Devolve o orçamento.' })
  @ApiQuery({ name: 'usuario_id', required: true })
  removerAjusteBolsa(@Param('id') id: string, @Param('pro_codigo', ParseIntPipe) pro: number, @Query('usuario_id') usuarioId?: string) {
    return this.service.removerAjusteBolsa(id, pro, usuarioId);
  }

  @Post(':id/enviar')
  @ApiOperation({ summary: 'Fecha a proposta: ENVIADO, ou APROVACAO se algum item está abaixo do mínimo.' })
  enviar(@Param('id') id: string, @Body() dto: AcaoOrcamentoDto) {
    return this.service.enviar(id, dto);
  }

  @Get(':id/mensagem')
  @ApiOperation({ summary: 'Texto para o WhatsApp + PDF (base64) do orçamento — o que a Estação envia no chat ativo.' })
  mensagem(@Param('id') id: string) {
    return this.service.mensagem(id);
  }

  @Get(':id/pdf')
  @ApiOperation({ summary: 'PDF do orçamento no leiaute que o cliente conhece (logo da AC).' })
  @ApiQuery({ name: 'desconto', required: false, enum: ['item', 'geral'], description: 'item (padrão): desconto na linha do produto; geral: uma vez, abaixo do subtotal.' })
  async pdf(@Param('id') id: string, @Res() res: FastifyReply, @Query('desconto') desconto?: string) {
    const { nome, dados } = await this.service.pdf(id, desconto);
    res.header('Content-Type', 'application/pdf');
    res.header('Content-Disposition', `inline; filename="${nome}"`);
    res.header('Cross-Origin-Resource-Policy', 'cross-origin');
    // A URL é a mesma a cada abertura e o conteúdo muda (itens, imposto, modo do desconto): sem
    // isto o navegador reabre o PDF antigo do cache em vez de pedir o atual.
    res.header('Cache-Control', 'no-store');
    return res.send(dados);
  }

  @Post(':id/entregue')
  @ApiOperation({ summary: 'Marca que o cliente RECEBEU a proposta (canal e hora).' })
  entregue(@Param('id') id: string, @Body() dto: EntregueOrcamentoDto) {
    return this.service.entregue(id, dto.canal);
  }

  // Aprovar e devolver decidem pelo papel de quem age: o usuário vem do `x-user-id` que o proxy
  // da intranet injeta a partir da sessão; o `usuario_id`/`usuario_nome` do body é descartado.
  @Post(':id/aprovar')
  @ApiOperation({ summary: 'Supervisor libera item abaixo do mínimo (APROVACAO → ENVIADO). Quem aprova: x-user-id.' })
  aprovar(@Param('id') id: string, @Headers('x-user-id') usuario?: string) {
    return this.service.aprovar(id, { usuario_id: usuario });
  }

  @Post(':id/devolver')
  @ApiOperation({ summary: 'Gerência devolve ao vendedor com motivo (APROVACAO → RASCUNHO). Quem devolve: x-user-id.' })
  devolver(@Param('id') id: string, @Body() dto: DevolverOrcamentoDto, @Headers('x-user-id') usuario?: string) {
    return this.service.devolver(id, { motivo: dto.motivo, usuario_id: usuario });
  }

  @Post(':id/desfecho')
  @ApiOperation({ summary: 'FECHADO (com referência no Celta) ou PERDIDO (com motivo).' })
  desfecho(@Param('id') id: string, @Body() dto: DesfechoOrcamentoDto) {
    return this.service.desfecho(id, dto);
  }

  @Post(':id/celta')
  @ApiOperation({ summary: 'Importa o orçamento FECHADO no Celta (api-vendas-service) e guarda o nº gerado.' })
  importarCelta(@Param('id') id: string) {
    return this.service.importarCelta(id);
  }

  @Post(':id/reabrir')
  @ApiOperation({ summary: 'Reabre para edição um FECHADO ainda não importado no Celta.' })
  reabrir(@Param('id') id: string) {
    return this.service.reabrir(id);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Cancela o orçamento (não apaga).' })
  cancelar(@Param('id') id: string, @Headers('x-user-id') usuario?: string, @Headers('x-app-token') token?: string) {
    return this.service.cancelar(id, { usuario, proxy: veioPeloProxy(token) });
  }
}
