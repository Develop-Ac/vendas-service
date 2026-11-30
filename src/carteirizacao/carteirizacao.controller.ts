import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Headers,
  Logger,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import { SoPeloProxy, veioPeloProxy } from '../common/so-pelo-proxy.guard';
import type { FastifyReply } from 'fastify';
import { CarteirizacaoService } from './carteirizacao.service';
import { FilaService } from './fila.service';
import { RetornoVendaPerdidaService } from './retorno-venda-perdida.service';
import { ResgateService } from './resgate.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { TrocaVendedorService } from './troca-vendedor.service';
import { SupervisaoService } from './supervisao.service';
import { GestaoService } from './gestao.service';
import { PainelVendedorService } from './painel-vendedor.service';
import { GestaoHojeService } from './gestao-hoje.service';
import { GestaoEmpresaService } from './gestao-empresa.service';
import { SubstituicaoService } from './substituicao.service';
import { PerfilClienteService } from './perfil-cliente.service';
import {
  AvisarVendedorDto,
  ConfigVendedorDto,
  ConfirmarCarteirizacaoDto,
  ConfirmarExclusaoDto,
  CriarCoberturaDto,
  DelegarTarefaDto,
  EncerrarCoberturaDto,
  DesfechoOrcamentoDto,
  GravarMetaAtacadoDto,
  ListarClientesQuery,
  MetaVendedorDto,
  SincronizarDto,
  StatusCliente,
  TransferirCarteiraDto,
  TrocarVendedorDto,
} from './dto/carteirizacao.dto';

const toBool = (v: unknown) => v === true || v === 'true' || v === '1';
const toNum = (v: unknown) =>
  v === undefined || v === null || v === '' ? undefined : Number(v);

@Controller('carteirizacao')
export class CarteirizacaoController {
  private readonly logger = new Logger(CarteirizacaoController.name);

  constructor(
    private readonly service: CarteirizacaoService,
    private readonly fila: FilaService,
    private readonly resgate: ResgateService,
    private readonly whatsapp: WhatsappService,
    private readonly troca: TrocaVendedorService,
    private readonly supervisao: SupervisaoService,
    private readonly gestao: GestaoService,
    private readonly retornos: RetornoVendaPerdidaService,
    private readonly painelVendedor: PainelVendedorService,
    private readonly gestaoHoje: GestaoHojeService,
    private readonly gerenciaEmpresa: GestaoEmpresaService,
    private readonly substituicao: SubstituicaoService,
    private readonly perfilCliente: PerfilClienteService,
  ) {}

  @Get('clientes')
  listarClientes(@Query() q: Record<string, string>) {
    return this.service.listarClientes(this.parseQuery(q));
  }

  @Get('clientes/export')
  async exportar(@Query() q: Record<string, string>, @Res() res: FastifyReply) {
    const csv = await this.service.exportarCsv(this.parseQuery(q));
    res.header('Content-Type', 'text/csv; charset=utf-8');
    res.header(
      'Content-Disposition',
      `attachment; filename="carteirizacao_clientes.csv"`,
    );
    res.send(csv);
  }

  @Get('vendedores')
  listarVendedores() {
    return this.service.listarVendedores();
  }

  // Clientes disponíveis (pool 356) que voltaram a comprar de um vendedor ATIVO no
  // cadastro de representantes depois de entrarem no pool, com o vendedor sugerido.
  @Get('para-carteirizar')
  paraCarteirizar() {
    return this.service.clientesParaCarteirizar();
  }

  // Confirma a carteirização dos clientes escolhidos com o vendedor sugerido:
  // grava no Celta e no histórico ("Cliente recuperado pelo vendedor").
  @Post('para-carteirizar/confirmar')
  confirmarCarteirizacao(@Body() dto: ConfirmarCarteirizacaoDto) {
    return this.troca.confirmarCarteirizacao(dto);
  }

  @Get('cliente/:cli/historico')
  historico(@Param('cli', ParseIntPipe) cli: number) {
    return this.service.historicoCliente(cli);
  }

  // Carga/reconciliação com o ERP (fonte da verdade). Usada pelo botão "Atualizar"
  // e pela carga diária automática. A troca manual (abaixo) grava primeiro no ERP,
  // então a carga encontra o mesmo vendedor e não desfaz nada.
  @Post('sincronizar')
  async sincronizar(@Body() dto: SincronizarDto) {
    const r = await this.service.sincronizar(dto ?? {});
    // Cliente novo/alterado na carga também entra no vínculo do sensor WhatsApp
    // (e adota o histórico pendente do número). Falha aqui não derruba a carga.
    if (!r.dryRun) {
      try {
        await this.whatsapp.seedContatos();
      } catch {
        /* sensor fora do ar não impede a carga da carteira */
      }
    }
    return r;
  }

  // Troca de vendedor pela supervisão/gerência: 1 ou N clientes, motivo obrigatório.
  // Grava no Celta (api-vendas) cliente a cliente; o que falhar volta em `falhas`.
  @Post('trocar-vendedor')
  trocarVendedor(@Body() dto: TrocarVendedorDto) {
    return this.troca.trocar(dto);
  }

  // Toda a carteira de um vendedor para outro (vendedor saiu, redistribuição).
  @Post('transferir-carteira')
  transferirCarteira(@Body() dto: TransferirCarteiraDto) {
    return this.troca.transferir(dto);
  }

  // Confirmar a exclusão de um cliente em revisão
  // (saiu da tabela de preço do atacado).
  @Post('cliente/:cli/confirmar-exclusao')
  confirmarExclusao(
    @Param('cli', ParseIntPipe) cli: number,
    @Body() dto: ConfirmarExclusaoDto,
  ) {
    return this.service.confirmarExclusao(cli, dto ?? {});
  }

  // ------------------------------------------------- Fila do dia (fase 1)
  // A fila do vendedor: gerada pela régua por curva, fecha SOZINHA por sinal
  // observado (orçamento/venda depois da geração), escala ao supervisor no
  // prazo estourado. A leitura já reconcilia — o que a tela mostra é o
  // constatado agora.
  @Get('fila')
  filaDoDia(@Query('rep') rep?: string) {
    return this.fila.listar({ rep_codigo: toNum(rep) });
  }

  // Geração manual/agendada (a carga diária também chama). Idempotente.
  // Também processa o retorno de venda perdida; falha nele não muda a resposta da fila:
  // vai para o log e volta em `retornos.erro`, para quem disparou saber o motivo.
  @Post('fila/gerar')
  async gerarFila() {
    const f = await this.fila.gerar();
    const retornos = await this.retornos
      .processar()
      .then(({ chegouPorRep, ...r }) => r)
      .catch((e) => {
        this.logger.error(`Retorno de venda perdida falhou: ${e?.message ?? e}`, e?.stack);
        return { erro: String(e?.message ?? e) };
      });
    return { ...f, retornos };
  }

  // Supervisão/gerência passa a tarefa a outro vendedor; a carteira não muda.
  // Quem age vem do `x-user-id` que o proxy da intranet injeta a partir da
  // sessão — o `usuario_id` do body é sempre descartado.
  @Post('fila/:id/delegar')
  delegarTarefa(@Param('id') id: string, @Body() dto: DelegarTarefaDto, @Headers('x-user-id') usuario?: string) {
    return this.fila.delegar(id, { ...dto, usuario_id: usuario });
  }

  // Cobertura de ausência por período: as tarefas do titular vão ao substituto
  // enquanto valer e voltam ao fim (data passou ou "encerrar agora"). Só gestão.
  @Get('coberturas')
  coberturas(@Headers('x-user-id') usuario?: string) {
    return this.fila.coberturas(usuario);
  }

  @Post('coberturas')
  criarCobertura(@Body() dto: CriarCoberturaDto, @Headers('x-user-id') usuario?: string) {
    return this.fila.criarCobertura({ ...dto, usuario_id: usuario });
  }

  @Post('coberturas/:id/encerrar')
  encerrarCobertura(@Param('id') id: string, @Body() dto: EncerrarCoberturaDto, @Headers('x-user-id') usuario?: string) {
    return this.fila.encerrarCobertura(id, { ...dto, usuario_id: usuario });
  }

  // ---------------------------------------- Esteira de resgate (fase 1, S3)
  // Colunas: a contatar -> contatado -> proposta -> recuperado | perdido. O
  // card avança SOZINHO por sinal observado (mensagem/orçamento/venda) — a
  // leitura já reconcilia, ninguém arrasta nada.
  @Get('resgate')
  esteiraResgate(@Query('rep') rep?: string, @Query('janelaDias') janelaDias?: string) {
    return this.resgate.listar({ rep_codigo: toNum(rep), janelaDias: toNum(janelaDias) });
  }

  // Painel esforço × resultado do supervisor: por vendedor, na janela —
  // orçamentos, mensagens, conclusões por sinal, escaladas, resgates, SLA e
  // motivos de perda. É a pauta da reunião semanal de 30 min.
  @Get('painel-esforco')
  painelEsforco(@Query('dias') dias?: string) {
    return this.resgate.painelEsforco(toNum(dias) ?? 7);
  }

  // A única digitação nova do vendedor: motivo do orçamento que não fechou
  // (1 toque, 6 opções). Upsert — remarcar corrige o motivo.
  @Post('orcamentos/:orcamento/desfecho')
  registrarDesfecho(
    @Param('orcamento', ParseIntPipe) orcamento: number,
    @Body() dto: DesfechoOrcamentoDto,
  ) {
    // Orçamento da intranet chega aqui com o número negativo. "Cliente adiou" nele exige a
    // data de retorno, que só o desfecho do próprio orçamento grava (POST /orcamento/:id/desfecho).
    if (orcamento < 0 && dto.motivo === 'CLIENTE_ADIOU') {
      throw new BadRequestException('Cliente adiou exige a data de retorno: marque pelo orçamento, com a data.');
    }
    return this.fila.registrarDesfecho(orcamento, dto);
  }

  // Fila "orçamentos sem desfecho" (CRM do Atacado, fase 1): emitidos há mais de
  // `carenciaDias` sem nenhuma venda do cliente na carência — a população da
  // pesquisa de motivo de perda. Fonte: sempre a erp-firebird-api.
  @Get('orcamentos-sem-desfecho')
  orcamentosSemDesfecho(
    @Query('rep') rep?: string,
    @Query('carenciaDias') carenciaDias?: string,
    @Query('janelaDias') janelaDias?: string,
  ) {
    return this.service.orcamentosSemDesfecho({
      rep_codigo: toNum(rep),
      carenciaDias: toNum(carenciaDias),
      janelaDias: toNum(janelaDias),
    });
  }

  // ------------------------------------------- Tela do supervisor do atacado
  // Os 9 KPIs do departamento no mês comissional (?ano&mes, padrão o vigente)
  // e o esforço mínimo por vendedor na semana (?semanaDesde&semanaAte,
  // padrão segunda até hoje), cada um contra a meta da gerência.
  @Get('supervisao')
  painelSupervisor(
    @Query('ano') ano?: string,
    @Query('mes') mes?: string,
    @Query('semanaDesde') semanaDesde?: string,
    @Query('semanaAte') semanaAte?: string,
  ) {
    return this.supervisao.painel({ ano: toNum(ano), mes: toNum(mes), semanaDesde, semanaAte });
  }

  // Esforço mínimo de um vendedor (bloco da tela de orçamento) ou de todos.
  @Get('esforco-minimo')
  esforcoMinimo(@Query('rep') rep?: string, @Query('desde') desde?: string, @Query('ate') ate?: string) {
    return this.supervisao.esforco({ rep_codigo: toNum(rep), desde, ate });
  }

  // Metas do departamento: vigentes + histórico (os parâmetros do prêmio só para a
  // gerência). Gravar é só da gerência. Papel pelo x-user-id: só pelo proxy.
  @Get('supervisao/metas')
  @UseGuards(SoPeloProxy)
  metasSupervisao(@Headers('x-user-id') usuario?: string) {
    return this.supervisao.metas(usuario);
  }

  @Post('supervisao/metas')
  @UseGuards(SoPeloProxy)
  gravarMetaSupervisao(@Body() dto: GravarMetaAtacadoDto, @Headers('x-user-id') usuario?: string) {
    return this.supervisao.gravarMeta({ ...dto, usuario_id: usuario });
  }

  // -------------------------------------------------- Gestão do atacado (/vendas/atacado)
  // O bloco `gerencia` e o reapurar dependem do papel do x-user-id: só pelo proxy.
  @Get('gestao/periodo')
  @UseGuards(SoPeloProxy)
  gestaoPeriodo(@Query('ano') ano?: string, @Query('mes') mes?: string) {
    return this.gestao.periodo(toNum(ano), toNum(mes));
  }

  @Get('gestao/visao-geral')
  @UseGuards(SoPeloProxy)
  gestaoVisaoGeral(@Query('ano') ano?: string, @Query('mes') mes?: string, @Headers('x-user-id') usuario?: string) {
    return this.gestao.visaoGeral(toNum(ano), toNum(mes), usuario);
  }

  // Tela inicial da gerência: empresa toda, todos os canais (só gerência/diretoria).
  @Get('gestao/empresa')
  @UseGuards(SoPeloProxy)
  gestaoEmpresa(@Query('ano') ano?: string, @Query('mes') mes?: string, @Headers('x-user-id') usuario?: string) {
    return this.gerenciaEmpresa.empresa(toNum(ano), toNum(mes), usuario);
  }

  @Get('gestao/equipe')
  @UseGuards(SoPeloProxy)
  gestaoEquipe(
    @Query('ano') ano?: string,
    @Query('mes') mes?: string,
    @Query('semanaDesde') semanaDesde?: string,
    @Query('semanaAte') semanaAte?: string,
    @Headers('x-user-id') usuario?: string,
  ) {
    return this.gestao.equipe(toNum(ano), toNum(mes), semanaDesde, semanaAte, usuario);
  }

  /** Tela inicial do gestor do atacado (mês comissional corrente). Só gestão de vendas pelo x-user-id. */
  @Get('gestao/hoje')
  @UseGuards(SoPeloProxy)
  gestaoHojeDoGestor(@Headers('x-user-id') usuario?: string) {
    return this.gestaoHoje.hoje(usuario);
  }

  /** Recado do gestor a um vendedor do atacado (badge e/ou WhatsApp). Só gestão de vendas pelo x-user-id. */
  @Post('gestao/avisar-vendedor')
  @UseGuards(SoPeloProxy)
  gestaoAvisarVendedor(@Body() body: AvisarVendedorDto, @Headers('x-user-id') usuario?: string) {
    return this.gestaoHoje.avisarVendedor(usuario, body);
  }

  /** Painel do vendedor do atacado (tela inicial) do mês comissional corrente. O rep sai do usuário do x-user-id. */
  @Get('painel-vendedor')
  @UseGuards(SoPeloProxy)
  painelDoVendedor(@Headers('x-user-id') usuario?: string) {
    return this.painelVendedor.painelDoUsuario(usuario);
  }

  /**
   * Motivos de perda dos orçamentos emitidos no mês calendário `mes` (AAAA-MM), para a aba
   * Canal, com as duas conversões e o nível do WhatsApp. Só gestão de vendas pelo x-user-id.
   */
  @Get('gestao/motivos-perda')
  @UseGuards(SoPeloProxy)
  gestaoMotivosPerda(@Query('mes') mes?: string, @Headers('x-user-id') usuario?: string) {
    return this.gestao.motivosPerda(mes, usuario);
  }

  /** Perfil do cliente pelos orçamentos (último cálculo guardado), para a aba Carteira. Só gestão (x-user-id). */
  @Get('gestao/perfil-clientes')
  @UseGuards(SoPeloProxy)
  gestaoPerfilClientes(@Headers('x-user-id') usuario?: string) {
    return this.perfilCliente.listar(usuario);
  }

  @Get('gestao/perfil-clientes/:cli')
  @UseGuards(SoPeloProxy)
  gestaoPerfilCliente(@Param('cli', ParseIntPipe) cli: number, @Headers('x-user-id') usuario?: string) {
    return this.perfilCliente.detalhe(usuario, cli);
  }

  /** Recalcula o perfil (a mesma conta da rotina diária); `gravar=0` só devolve o resumo, sem gravar. Só gestão. */
  @Post('gestao/perfil-clientes/recalcular')
  @UseGuards(SoPeloProxy)
  gestaoPerfilRecalcular(
    @Query('de') de?: string,
    @Query('ate') ate?: string,
    @Query('gravar') gravar?: string,
    @Headers('x-user-id') usuario?: string,
  ) {
    return this.perfilCliente.recalcular(usuario, { de, ate, gravar: gravar == null || gravar === '' ? undefined : toBool(gravar) });
  }

  /** Sem ano/mês: lista dos meses fechados. Com ano/mês: a foto do mês (sem `gerencia` para quem não é gerência). */
  @Get('gestao/fechamento')
  @UseGuards(SoPeloProxy)
  gestaoFechamento(@Query('ano') ano?: string, @Query('mes') mes?: string, @Headers('x-user-id') usuario?: string) {
    if (ano == null && mes == null) return this.gestao.fechamentos();
    return this.gestao.fechamento(Number(ano), Number(mes), usuario);
  }

  /** Reapura e regrava a foto do mês. Só gerência (x-user-id). */
  @Post('gestao/fechamento')
  @UseGuards(SoPeloProxy)
  async gestaoReapurar(@Query('ano') ano: string, @Query('mes') mes: string, @Headers('x-user-id') usuario?: string) {
    const por = await this.gestao.gerenteDoFechamento(usuario);
    return this.gestao.fechar(Number(ano), Number(mes), por);
  }

  /** Reexecuta a reclassificação dos orçamentos substituídos (a mesma da rotina diária). Só gestão (x-user-id). */
  @Post('orcamentos/substituicao')
  @UseGuards(SoPeloProxy)
  orcamentosSubstituicao(@Query('desde') desde?: string, @Headers('x-user-id') usuario?: string) {
    return this.substituicao.reexecutar(usuario, desde);
  }

  // -------------------------------------------------- Fase 2: acompanhamento
  @Get('indicadores/vendedores')
  indicadoresVendedores(@Query('janelaDias') janelaDias?: string) {
    return this.service.indicadoresVendedores(toNum(janelaDias));
  }

  @Get('indicadores/cliente/:cli')
  indicadoresCliente(
    @Param('cli', ParseIntPipe) cli: number,
    @Query('janelaDias') janelaDias?: string,
  ) {
    return this.service.indicadoresCliente(cli, toNum(janelaDias));
  }

  @Get('alertas')
  alertas(@Query('janelaDias') janelaDias?: string) {
    return this.service.alertas(toNum(janelaDias));
  }

  @Get('vendedores/:rep/config')
  getConfig(@Param('rep', ParseIntPipe) rep: number) {
    return this.service.getConfigVendedor(rep);
  }

  @Put('vendedores/:rep/config')
  salvarConfig(@Param('rep', ParseIntPipe) rep: number, @Body() dto: ConfigVendedorDto) {
    return this.service.salvarConfigVendedor(rep, dto ?? {});
  }

  // ------------------------------------------------- Fase 3: metas & perform.
  // Lucro, lucratividade e markup só saem para a gerência. Quem é o usuário só vale quando
  // a chamada veio do proxy da intranet; chamada direta recebe a lista sem esses campos.
  @Get('metas')
  metas(
    @Query('ano') ano?: string,
    @Query('mes') mes?: string,
    @Query('canal') canal?: string,
    @Headers('x-app-token') token?: string,
    @Headers('x-user-id') usuario?: string,
  ) {
    return this.service.metasVendedores(toNum(ano), toNum(mes), canal, veioPeloProxy(token) ? usuario : undefined);
  }

  @Put('metas/:rep')
  setMeta(@Param('rep', ParseIntPipe) rep: number, @Body() dto: MetaVendedorDto) {
    return this.service.setMetaVendedor(rep, dto);
  }

  // Dados do painel de vendas (Metabase) de um vendedor: nome + período vigente.
  @Get('painel-vendas')
  painelVendas(@Query('rep', ParseIntPipe) rep: number) {
    return this.service.painelVendas(rep);
  }

  // Dados do painel de Supervisão Atacado: equipe (vendedores do canal) + período.
  // ini/fim (opcionais) = período visualizado; a equipe é resolvida pelo histórico de canal nessa data.
  @Get('painel-supervisao')
  painelSupervisao(@Query('ini') ini?: string, @Query('fim') fim?: string) {
    return this.service.painelSupervisao(ini, fim);
  }

  // Equipe do atacado no período (dropdown de vendedor do supervisor): quem vendeu no
  // canal + quem está cadastrado como "Vendedor (Atacado)" na tela de Representantes.
  @Get('equipe-atacado-periodo')
  equipeAtacadoPeriodo(@Query('ini') ini: string, @Query('fim') fim: string) {
    return this.service.equipeAtacadoPeriodo(ini, fim);
  }

  // KPIs de carteira do supervisor: equipe inteira ou 1 vendedor (?vendedor=).
  @Get('painel-carteira-supervisao')
  painelCarteiraSupervisao(
    @Query('vendedor') vendedor?: string,
    @Query('ini') ini?: string,
    @Query('fim') fim?: string,
  ) {
    return this.service.painelCarteiraSupervisao(vendedor, ini ?? '', fim ?? '');
  }

  // ------------------------------------------------- Gerência (empresa toda)
  // Painel da Gerência: todos os vendedores (filtro agregado) + período.
  @Get('painel-gerencia')
  painelGerencia(@Query('ini') ini?: string, @Query('fim') fim?: string) {
    return this.service.painelGerencia(ini, fim);
  }

  // Todos os vendedores da empresa com venda no período (dropdown da Gerência).
  @Get('vendedores-empresa-periodo')
  vendedoresEmpresaPeriodo(@Query('ini') ini: string, @Query('fim') fim: string) {
    return this.service.vendedoresEmpresaComVenda(ini, fim);
  }

  // KPIs de carteira da Gerência: empresa inteira ou 1 vendedor (?vendedor=).
  @Get('painel-carteira-gerencia')
  painelCarteiraGerencia(
    @Query('vendedor') vendedor?: string,
    @Query('ini') ini?: string,
    @Query('fim') fim?: string,
  ) {
    return this.service.painelCarteiraGerencia(vendedor, ini ?? '', fim ?? '');
  }

  // Lookup codigo_ibge -> lat/lng para o mapa de calor de vendas por município.
  @Get('municipios-geo')
  municipiosGeo() {
    return this.service.municipiosGeo();
  }

  // KPIs de carteira do painel (qtde em carteira do Postgres, com venda e positivação).
  @Get('painel-carteira')
  painelCarteira(
    @Query('rep', ParseIntPipe) rep: number,
    @Query('ini') ini: string,
    @Query('fim') fim: string,
  ) {
    return this.service.painelCarteira(rep, ini, fim);
  }

  private parseQuery(q: Record<string, string>): ListarClientesQuery {
    return {
      page: toNum(q.page),
      pageSize: toNum(q.pageSize),
      status: (q.status as StatusCliente) || undefined,
      rep_codigo: toNum(q.rep_codigo),
      semVendedor: q.semVendedor != null ? toBool(q.semVendedor) : undefined,
      uf: q.uf || undefined,
      busca: q.busca || undefined,
      faturamentoMin: toNum(q.faturamentoMin),
      faturamentoMax: toNum(q.faturamentoMax),
      altoFaturamento: q.altoFaturamento != null ? toBool(q.altoFaturamento) : undefined,
      queda: q.queda != null ? toBool(q.queda) : undefined,
      novo: q.novo != null ? toBool(q.novo) : undefined,
      risco: q.risco != null ? toBool(q.risco) : undefined,
      revisao: q.revisao != null ? toBool(q.revisao) : undefined,
      curvaAbc: (q.curvaAbc as 'A' | 'B' | 'C') || undefined,
      quadrante: (q.quadrante as ListarClientesQuery['quadrante']) || undefined,
      scoreFaixa: (q.scoreFaixa as 'A' | 'B' | 'C' | 'D') || undefined,
      ordenarPor: q.ordenarPor || undefined,
      ordem: q.ordem === 'asc' ? 'asc' : q.ordem === 'desc' ? 'desc' : undefined,
      janelaDias: toNum(q.janelaDias),
    };
  }
}
