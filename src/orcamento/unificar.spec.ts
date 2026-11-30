import { erroUnificar, montarUnificado, OrcamentoOrigem } from './unificar';

/** Unificar orçamentos: uma linha por produto com o valor do mais recente e quem pode unificar. */
describe('unificar orçamentos', () => {
  const item = (pro_codigo: number, quantidade: number, preco_unit: number, extra: Record<string, unknown> = {}) => ({
    pro_codigo, descricao: `P${pro_codigo}`, quantidade, preco_unit, desc_pct: 0, ...extra,
  });
  const orc = (id: string, created_at: string, extra: Partial<OrcamentoOrigem> = {}): OrcamentoOrigem => ({
    id, cli_codigo: 10, rep_codigo: 7, status: 'ENVIADO', celta_orcamento: null, created_at, observacao: null,
    cp_codigo: 1, fp_codigo: 'BOL', presencial: false, meia_nota: false, itens: [], ...extra,
  });
  const vendedor = { gestao: false, rep: 7 };

  it('repetido vira uma linha com quantidade e preço do mais recente, sem somar, na posição da primeira vez', () => {
    const antigo = orc('a', '2026-11-01T10:00:00Z', { itens: [item(1, 2, 10), item(2, 1, 5)] });
    const novo = orc('b', '2026-11-20T10:00:00Z', { itens: [item(3, 4, 7), item(1, 5, 9)] });
    const { itens, repetidos } = montarUnificado([novo, antigo]);
    expect(itens.map((i) => [i.pro_codigo, i.quantidade, i.preco_unit])).toEqual([[1, 5, 9], [2, 1, 5], [3, 4, 7]]);
    expect(repetidos).toEqual([{ pro_codigo: 1, descricao: 'P1' }]);
  });

  it('cabeçalho do mais recente e observações na ordem dos orçamentos', () => {
    const a = orc('a', '2026-11-01T10:00:00Z', { observacao: 'primeira', cp_codigo: 1, fp_codigo: 'BOL', presencial: false });
    const b = orc('b', '2026-11-05T10:00:00Z', { observacao: '  ' });
    const c = orc('c', '2026-11-10T10:00:00Z', { observacao: 'terceira', cp_codigo: 4, fp_codigo: 'CCR', presencial: true, meia_nota: true });
    const { cabecalho } = montarUnificado([c, a, b]);
    expect(cabecalho).toEqual({ cli_codigo: 10, cp_codigo: 4, fp_codigo: 'CCR', presencial: true, meia_nota: true, observacao: 'primeira\nterceira' });
  });

  it('observação juntada é cortada no limite do DTO', () => {
    const { cabecalho } = montarUnificado([orc('a', '2026-11-01', { observacao: 'x'.repeat(1500) }), orc('b', '2026-11-02', { observacao: 'y'.repeat(1500) })]);
    expect(cabecalho.observacao).toHaveLength(2000);
  });

  it('pedir_ajuste não é herdado', () => {
    const { itens } = montarUnificado([orc('a', '2026-11-01', { itens: [item(1, 1, 10, { pedir_ajuste: true })] }), orc('b', '2026-11-02')]);
    expect(itens[0]).not.toHaveProperty('pedir_ajuste');
  });

  it('erroUnificar: recusa outro cliente, FECHADO/PERDIDO, Celta, orçamento de colega e um orçamento só', () => {
    const a = orc('a', '2026-11-01');
    expect(erroUnificar([a, orc('b', '2026-11-02', { cli_codigo: 11 })], vendedor)).toMatch('mesmo cliente');
    expect(erroUnificar([a, orc('b', '2026-11-02', { status: 'FECHADO' })], vendedor)).toMatch('rascunho');
    expect(erroUnificar([a, orc('b', '2026-11-02', { status: 'PERDIDO' })], vendedor)).toMatch('rascunho');
    expect(erroUnificar([a, orc('b', '2026-11-02', { celta_orcamento: 123 })], vendedor)).toMatch('Celta');
    expect(erroUnificar([a, orc('b', '2026-11-02', { rep_codigo: 8 })], vendedor)).toMatch('seus');
    expect(erroUnificar([a], vendedor)).toMatch('2 orçamentos');
    expect(erroUnificar([a, a], vendedor)).toMatch('2 orçamentos');
  });

  it('erroUnificar: gestão unifica de qualquer vendedor; mais de 200 produtos é recusado', () => {
    const a = orc('a', '2026-11-01', { status: 'RASCUNHO' });
    expect(erroUnificar([a, orc('b', '2026-11-02', { rep_codigo: 8, status: 'ADIADO' })], { gestao: true, rep: null })).toBeNull();
    const muitos = (de: number) => Array.from({ length: 101 }, (_, k) => item(de + k, 1, 1));
    expect(erroUnificar([orc('a', '2026-11-01', { itens: muitos(0) }), orc('b', '2026-11-02', { itens: muitos(1000) })], vendedor)).toMatch('200');
  });
});
