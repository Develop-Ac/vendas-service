import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SubstituicaoService } from './substituicao.service';

/**
 * Reclassificação diária dos orçamentos substituídos: 01:15 (Cuiabá). A primeira execução lê o
 * histórico inteiro da intranet; as seguintes, os últimos 15 dias. `ORCAMENTO_SUBSTITUICAO_CRON=off`
 * desliga; a gestão reexecuta por POST /carteirizacao/orcamentos/substituicao.
 */
const EXPRESSAO = process.env.ORCAMENTO_SUBSTITUICAO_CRON ?? '15 1 * * *';
const DESLIGADO = EXPRESSAO.trim().toLowerCase() === 'off';

@Injectable()
export class SubstituicaoScheduler {
  private readonly logger = new Logger(SubstituicaoScheduler.name);

  constructor(private readonly substituicao: SubstituicaoService) {}

  @Cron(DESLIGADO ? '0 0 1 1 *' : EXPRESSAO, { name: 'orcamento-substituicao', timeZone: 'America/Cuiaba', disabled: DESLIGADO })
  async diaria() {
    try {
      await this.substituicao.reclassificar();
    } catch (e) {
      this.logger.error(`Reclassificação dos orçamentos substituídos falhou: ${(e as Error).message}`);
    }
  }
}
