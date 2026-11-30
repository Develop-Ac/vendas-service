import { diaCuiaba } from './carteirizacao.erp.repository';
import { ApontamentoSemResposta, cfgSemResposta, liberaSemRespostaEm, msgSemResposta, podeSemResposta, sugestoes } from './sem-resposta';

describe('sem resposta: prazo de 3 dias', () => {
  it('padrões 3 / 7 / 15', () => {
    expect(cfgSemResposta()).toEqual({ prazoDias: 3, sugestaoDias: 7, sugestaoValidadeDias: 15 });
  });

  it('2 dias recusa, 3 dias aceita', () => {
    expect(podeSemResposta('2026-11-27', '2026-11-29', 3)).toBe(false);
    expect(podeSemResposta('2026-11-27', '2026-11-30', 3)).toBe(true);
    expect(liberaSemRespostaEm('2026-11-29', 3)).toBe('2026-12-02');
  });

  it('virada do dia em Cuiabá: envio às 22h de 27/11 (02h UTC de 28/11) conta de 27/11', () => {
    const base = diaCuiaba(new Date('2026-11-28T02:00:00Z'));
    expect(base).toBe('2026-11-27');
    // 30/11 às 21h em Cuiabá (01h UTC de 01/12) ainda é 30/11: já liberado
    expect(podeSemResposta(base, diaCuiaba(new Date('2026-12-01T01:00:00Z')), 3)).toBe(true);
    // 29/11 às 23h em Cuiabá (03h UTC de 30/11): ainda não
    expect(podeSemResposta(base, diaCuiaba(new Date('2026-11-30T03:00:00Z')), 3)).toBe(false);
  });

  it('mensagem com o dia de liberação', () => {
    expect(msgSemResposta('2026-11-29', 3, 'envio')).toBe(
      'Sem resposta só vale a partir de 3 dias do envio do orçamento (libera em 02/12).',
    );
  });
});

describe('sem resposta: sugestão de contato 7 dias depois', () => {
  const cfg = { sugestaoDias: 7, sugestaoValidadeDias: 15 };
  // Apontado em 23/11 às 08h de Cuiabá: sugestão de 30/11 até 14/12.
  const ap = (o: Partial<ApontamentoSemResposta> = {}): ApontamentoSemResposta => ({
    orcamento: 501, origem: 'CELTA', numero: 501, intranet_id: null, total: 100,
    apontado_em: new Date('2026-11-23T12:00:00Z'), cli_codigo: 1, cli_nome: 'C1', rep_codigo: 10, rep_nome: 'ANA', ...o,
  });
  const cli = (o: any = {}) => new Map([[1, { data_ult_compra: null, ult_orcamento: null, fone: '65', cli_nome: 'C1', rep_codigo: 20, rep_nome: 'BIA', ...o }]]);
  const em = (iso: string) => new Date(iso);

  it('aparece no 7º dia e não no 6º', () => {
    expect(sugestoes([ap()], cli(), new Map(), em('2026-11-30T12:00:00Z'), cfg)).toEqual([
      { orcamento: 501, origem: 'CELTA', numero: 501, intranet_id: null, total: 100, apontado_em: '2026-11-23T12:00:00.000Z',
        cli_codigo: 1, cli_nome: 'C1', fone: '65', rep_codigo: 10, rep_nome: 'ANA' },
    ]);
    // 29/11 às 23h de Cuiabá ainda é o 6º dia
    expect(sugestoes([ap()], cli(), new Map(), em('2026-11-30T03:00:00Z'), cfg)).toEqual([]);
  });

  it('some depois da validade (15 dias a partir da sugestão)', () => {
    expect(sugestoes([ap()], cli(), new Map(), em('2026-12-14T23:00:00Z'), cfg)).toHaveLength(1);
    expect(sugestoes([ap()], cli(), new Map(), em('2026-12-15T12:00:00Z'), cfg)).toEqual([]);
  });

  it('some com compra ou orçamento novo depois do apontamento', () => {
    const agora = em('2026-12-01T12:00:00Z');
    expect(sugestoes([ap()], cli({ data_ult_compra: em('2026-11-25T00:00:00Z') }), new Map(), agora, cfg)).toEqual([]);
    expect(sugestoes([ap()], cli({ ult_orcamento: em('2026-11-26T00:00:00Z') }), new Map(), agora, cfg)).toEqual([]);
    // compra anterior ao apontamento não conta
    expect(sugestoes([ap()], cli({ data_ult_compra: em('2026-11-20T00:00:00Z') }), new Map(), agora, cfg)).toHaveLength(1);
  });

  it('some com mensagem do vendedor a partir do dia da sugestão; antes dela, não', () => {
    const agora = em('2026-12-01T12:00:00Z');
    expect(sugestoes([ap()], cli(), new Map([[1, em('2026-11-30T05:00:00Z')]]), agora, cfg)).toEqual([]);
    expect(sugestoes([ap()], cli(), new Map([[1, em('2026-11-27T12:00:00Z')]]), agora, cfg)).toHaveLength(1);
  });

  it('sem vendedor no apontamento fica com o da carteira; mais antigo primeiro', () => {
    const r = sugestoes(
      [ap({ orcamento: -7, rep_codigo: null, rep_nome: null, apontado_em: em('2026-11-22T12:00:00Z') }), ap({ orcamento: 501, apontado_em: em('2026-11-21T12:00:00Z') })],
      cli(), new Map(), em('2026-12-01T12:00:00Z'), cfg,
    );
    expect(r.map((s) => [s.orcamento, s.rep_codigo, s.rep_nome])).toEqual([[501, 10, 'ANA'], [-7, 20, 'BIA']]);
  });
});
