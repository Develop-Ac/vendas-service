import type { QuadranteCliente } from '../carteirizacao.service';
export type StatusCliente = 'ATIVO' | 'INATIVO' | 'SEM_CARTEIRA' | 'DISPONIVEL';

export interface ListarClientesQuery {
  page?: number;
  pageSize?: number;
  status?: StatusCliente;
  rep_codigo?: number;
  semVendedor?: boolean;
  uf?: string;
  busca?: string;
  faturamentoMin?: number;
  faturamentoMax?: number;
  altoFaturamento?: boolean;
  queda?: boolean;
  novo?: boolean;
  risco?: boolean;
  revisao?: boolean;
  curvaAbc?: 'A' | 'B' | 'C';
  quadrante?: QuadranteCliente;
  scoreFaixa?: 'A' | 'B' | 'C' | 'D';
  ordenarPor?: string;
  ordem?: 'asc' | 'desc';
  janelaDias?: number;
}

export class AtribuirDto {
  cli_codigo: number;
  rep_codigo: number;
  motivo?: string;
  canal?: string;
  observacao?: string;
  usuario_id?: string;
  usuario_nome?: string;
}

export class AtribuirLoteDto {
  cli_codigos: number[];
  rep_codigo: number;
  motivo?: string;
  usuario_id?: string;
  usuario_nome?: string;
}

export class TransferirDto {
  rep_origem: number;
  rep_destino: number;
  cli_codigos?: number[]; // se vazio, transfere toda a carteira do rep_origem
  motivo?: string;
  usuario_id?: string;
  usuario_nome?: string;
}

/**
 * Troca de vendedor feita pela supervisão/gerência: grava no Celta e espelha.
 * Um cliente ou vários (lote); o motivo é obrigatório e vai para o histórico.
 */
export class TrocarVendedorDto {
  cli_codigos: number[];
  rep_codigo: number;
  motivo: string;
  usuario_id?: string;
  usuario_nome?: string;
}

/** Toda a carteira de `rep_origem` para `rep_codigo` (ex.: vendedor saiu). */
export class TransferirCarteiraDto extends TrocarVendedorDto {
  rep_origem: number;
}

/** Meta nova de um indicador da tela do supervisor (só a gerência grava). */
export class GravarMetaAtacadoDto {
  indicador: string;
  valor: number;
  faixa_amarela?: number;
  vigente_desde?: string; // yyyy-mm-dd; padrão = início do mês comissional atual
  observacao?: string;
  usuario_id?: string;
  usuario_nome?: string;
}

/** Confirmar carteirização (tela "Para carteirizar"): o vendedor é o sugerido. */
export class ConfirmarCarteirizacaoDto {
  cli_codigos: number[];
  usuario_id?: string;
  usuario_nome?: string;
}

export class RemoverDto {
  motivo?: string;
  usuario_id?: string;
  usuario_nome?: string;
}

/**
 * Desfecho de um orçamento sem venda — a única digitação nova do vendedor na
 * fase 1 (1 toque, 6 motivos). Os dados do orçamento vêm da própria fila
 * (cópia do ERP na hora do clique); o motivo é validado no FilaService.
 */
export class DesfechoOrcamentoDto {
  motivo: string; // PRECO (preço/concorrente) | PRAZO_FRETE | SEM_ESTOQUE | CLIENTE_ADIOU | CREDITO_BLOQUEADO | SEM_RESPOSTA (3+ dias da emissão)
  cli_codigo: number;
  cli_nome?: string;
  rep_codigo?: number;
  rep_nome?: string;
  emissao?: string;
  total?: number;
  observacao?: string;
  usuario_id?: string;
  usuario_nome?: string;
}

/**
 * Passar uma tarefa da fila a outro vendedor (supervisão/gerência). Nos DTOs de
 * fila e cobertura, `usuario_id` é preenchido pelo controller com o `x-user-id`.
 */
export class DelegarTarefaDto {
  rep_codigo: number;
  usuario_id?: string;
}

/** Cobertura de ausência: as tarefas do titular vão ao substituto no período (datas inclusive). */
export class CriarCoberturaDto {
  rep_titular_codigo: number;
  rep_substituto_codigo: number;
  inicio: string; // yyyy-mm-dd
  fim: string; // yyyy-mm-dd
  usuario_id?: string;
}

export class EncerrarCoberturaDto {
  usuario_id?: string;
}

export class SeedDto {
  // 'rep_codigo' (default) = só cadastro; 'hibrido' = rep_codigo + vendedor dominante; 'vendas' = só vendas
  estrategia?: 'rep_codigo' | 'hibrido' | 'vendas';
  dryRun?: boolean;
}

export class SincronizarDto {
  // se true, apenas conta as diferenças sem gravar
  dryRun?: boolean;
  usuario_id?: string;
  usuario_nome?: string;
}

export class ConfirmarExclusaoDto {
  motivo?: string;
  usuario_id?: string;
  usuario_nome?: string;
}

export class ConfigVendedorDto {
  rep_nome?: string;
  capacidade_max?: number | null;
  canal?: string | null;
  ativo?: boolean;
  meta_faturamento?: number | null;
  observacao?: string | null;
}

export class MetaVendedorDto {
  ano: number;
  mes: number;
  valor_meta: number;
  rep_nome?: string;
  observacao?: string;
  usuario_id?: string;
}

export class RedistribuirDto {
  // vendedores que participam do balanceamento (origem e destino do pool)
  rep_codigos: number[];
  // incluir também os clientes "sem carteira" no pool a distribuir
  incluirSemCarteira?: boolean;
  // critério de balanceamento
  criterio?: 'quantidade' | 'faturamento';
  // respeitar capacidade_max configurada por vendedor
  respeitarCapacidade?: boolean;
  dryRun?: boolean;
  motivo?: string;
  usuario_id?: string;
  usuario_nome?: string;
}

/** Recado do gestor ao vendedor (POST gestao/avisar-vendedor); validado em `validarAviso`. */
export class AvisarVendedorDto {
  rep_codigo: number;
  texto: string;
  canais: ('badge' | 'whatsapp')[];
  // tela da intranet que o aviso abre (começa com "/")
  link?: string;
}
