/**
 * Canal de venda da encomenda de peças, escolhido pelo vendedor na criação.
 * Gravado como está em `ven_encomenda_pecas.canal_venda`; o rótulo é da tela.
 */
export const CANAIS_VENDA = ['varejo', 'atacado', 'atacado_especial'] as const;
export type CanalVenda = (typeof CANAIS_VENDA)[number];
