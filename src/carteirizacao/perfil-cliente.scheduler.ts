import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PerfilClienteService } from './perfil-cliente.service';

/**
 * Cálculo diário do perfil do cliente pelos orçamentos: 02:30 (Cuiabá), depois da reclassificação dos
 * substituídos (01:15). `PERFIL_CLIENTE_CRON=off` desliga. Falha só vai ao log; o perfil anterior fica.
 */
const EXPRESSAO = process.env.PERFIL_CLIENTE_CRON ?? '30 2 * * *';
const DESLIGADO = EXPRESSAO.trim().toLowerCase() === 'off';

@Injectable()
export class PerfilClienteScheduler {
  private readonly logger = new Logger(PerfilClienteScheduler.name);

  constructor(private readonly perfil: PerfilClienteService) {}

  @Cron(DESLIGADO ? '0 0 1 1 *' : EXPRESSAO, { name: 'perfil-cliente-orcamento', timeZone: 'America/Cuiaba', disabled: DESLIGADO })
  async diaria() {
    try {
      await this.perfil.calcular();
    } catch (e) {
      this.logger.error(`Cálculo do perfil do cliente falhou: ${(e as Error).message}`);
    }
  }
}
