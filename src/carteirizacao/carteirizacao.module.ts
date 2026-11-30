import { Module } from '@nestjs/common';
import { ScheduleModule } from '@nestjs/schedule';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { CarteirizacaoController } from './carteirizacao.controller';
import { CarteirizacaoService } from './carteirizacao.service';
import { CarteirizacaoSqlServerRepository } from './carteirizacao.sqlserver.repository';
import { CarteirizacaoPrismaRepository } from './carteirizacao.prisma.repository';
import { CarteirizacaoErpRepository } from './carteirizacao.erp.repository';
import { CarteirizacaoSyncScheduler } from './carteirizacao.sync.scheduler';
import { FilaService } from './fila.service';
import { RetornoVendaPerdidaService } from './retorno-venda-perdida.service';
import { AvisosVendasService } from '../common/avisos/avisos-vendas.service';
import { ResgateService } from './resgate.service';
import { TrocaVendedorService } from './troca-vendedor.service';
import { CarteirizacaoCeltaClient } from './carteirizacao.celta.client';
import { SupervisaoService } from './supervisao.service';
import { GestaoService } from './gestao.service';
import { PainelVendedorService } from './painel-vendedor.service';
import { GestaoHojeService } from './gestao-hoje.service';
import { GestaoEmpresaService } from './gestao-empresa.service';
// Só depende do PrismaService global; importar o OfertaModule fecharia um ciclo de módulos.
import { OfertaRepository } from '../oferta/oferta.repository';
import { GestaoFechamentoScheduler } from './gestao-fechamento.scheduler';
import { SubstituicaoService } from './substituicao.service';
import { SubstituicaoScheduler } from './substituicao.scheduler';
import { PerfilClienteService } from './perfil-cliente.service';
import { PerfilClienteScheduler } from './perfil-cliente.scheduler';
import { OrcamentoModule } from '../orcamento/orcamento.module';
import { MssqlService } from 'src/common/mssql/mssql.service';
 
@Module({
  imports: [ScheduleModule.forRoot(), WhatsappModule, OrcamentoModule],
  controllers: [CarteirizacaoController],
  providers: [
    CarteirizacaoService,
    CarteirizacaoSqlServerRepository,
    CarteirizacaoErpRepository,
    CarteirizacaoPrismaRepository,
    CarteirizacaoSyncScheduler,
    FilaService,
    RetornoVendaPerdidaService,
    AvisosVendasService,
    ResgateService,
    TrocaVendedorService,
    CarteirizacaoCeltaClient,
    SupervisaoService,
    GestaoService,
    PainelVendedorService,
    GestaoHojeService,
    GestaoEmpresaService,
    OfertaRepository,
    GestaoFechamentoScheduler,
    SubstituicaoService,
    SubstituicaoScheduler,
    PerfilClienteService,
    PerfilClienteScheduler,
    MssqlService
  ],
  exports: [CarteirizacaoService],
})
export class CarteirizacaoModule {}
