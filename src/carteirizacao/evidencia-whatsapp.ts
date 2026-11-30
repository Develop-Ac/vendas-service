/**
 * Evidência do WhatsApp sobre um orçamento (só para a gestão): o que a conversa
 * com o cliente mostra nos dias seguintes ao orçamento, pelas mensagens de
 * `ven_wa_mensagem`. Regra pura; quem lê as mensagens é o repositório.
 */
export type NivelWhatsapp = 'SEM_RETORNO' | 'RESPONDEU_E_PAROU' | 'ULTIMA_DO_CLIENTE' | 'SEM_CONVERSA';

export interface MensagemWhatsapp {
  direcao: 'ENVIADA' | 'RECEBIDA';
  timestamp: Date;
}

/**
 * Nível da conversa de `desde` (instante do orçamento) até `dias` depois:
 * nenhuma mensagem = SEM_CONVERSA; só ENVIADAS = SEM_RETORNO; o cliente
 * respondeu e a última foi do vendedor = RESPONDEU_E_PAROU; a última foi do
 * cliente = ULTIMA_DO_CLIENTE.
 */
export function nivelWhatsapp(mensagens: MensagemWhatsapp[], desde: Date, dias = 7): NivelWhatsapp {
  const ate = desde.getTime() + dias * 86_400_000;
  const janela = mensagens
    .filter((m) => m.timestamp.getTime() >= desde.getTime() && m.timestamp.getTime() < ate)
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  if (!janela.length) return 'SEM_CONVERSA';
  if (!janela.some((m) => m.direcao === 'RECEBIDA')) return 'SEM_RETORNO';
  return janela[janela.length - 1].direcao === 'RECEBIDA' ? 'ULTIMA_DO_CLIENTE' : 'RESPONDEU_E_PAROU';
}
