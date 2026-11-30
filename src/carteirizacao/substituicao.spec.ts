import { OrcRegra, reconciliar, substituicoes } from './substituicao';

const orc = (over: Partial<OrcRegra> & { chave: number }): OrcRegra => ({
  pessoa: 'AUTO VIDROS SINOP',
  dia: '2026-11-02',
  instante: null,
  produtos: [1, 2, 3, 4],
  elegivel: true,
  substitui: true,
  ...over,
});

describe('substituicoes', () => {
  it('janela de 7 dias: 7 entra, 8 não', () => {
    expect(substituicoes([orc({ chave: 10 }), orc({ chave: 11, dia: '2026-11-09' })]).get(10)).toBe(11);
    expect(substituicoes([orc({ chave: 10 }), orc({ chave: 11, dia: '2026-11-10' })]).has(10)).toBe(false);
  });

  it('metade dos produtos dele: 2 de 4 entra, 1 de 3 não', () => {
    expect(substituicoes([orc({ chave: 10 }), orc({ chave: 11, dia: '2026-11-03', produtos: [2, 4, 9] })]).get(10)).toBe(11);
    expect(
      substituicoes([orc({ chave: 10, produtos: [1, 2, 3] }), orc({ chave: 11, dia: '2026-11-03', produtos: [3, 8, 9] })]).has(10),
    ).toBe(false);
  });

  it('mesmo nome com códigos de cadastro diferentes (49255 e 49320) casa; outro cliente não', () => {
    // a pessoa já chega resolvida pelo nome do cadastro; sem nome, fica o código e não casa com outro
    expect(substituicoes([orc({ chave: 10 }), orc({ chave: -5, dia: '2026-11-04', instante: 1 })]).get(10)).toBe(-5);
    expect(substituicoes([orc({ chave: 10, pessoa: 49255 }), orc({ chave: 11, pessoa: 49320, dia: '2026-11-04' })]).size).toBe(0);
  });

  it('posterior RASCUNHO ou CANCELADO não conta', () => {
    expect(substituicoes([orc({ chave: 10 }), orc({ chave: -5, dia: '2026-11-04', instante: 1, substitui: false })]).size).toBe(0);
  });

  it('escolhe o posterior mais próximo e forma cadeia A→B→C', () => {
    const r = substituicoes([
      orc({ chave: -1, instante: 100 }),
      orc({ chave: -3, dia: '2026-11-05', instante: 300 }),
      orc({ chave: -2, dia: '2026-11-03', instante: 200 }),
    ]);
    expect(r.get(-1)).toBe(-2);
    expect(r.get(-2)).toBe(-3);
    expect(r.has(-3)).toBe(false);
  });

  it('mesmo dia: instante quando os dois têm, nº quando nenhum tem, e Celta × intranet não conta', () => {
    expect(substituicoes([orc({ chave: -2, instante: 200 }), orc({ chave: -1, instante: 100 })]).get(-1)).toBe(-2);
    expect(substituicoes([orc({ chave: 11 }), orc({ chave: 10 })]).get(10)).toBe(11);
    expect(substituicoes([orc({ chave: 10 }), orc({ chave: -1, instante: 100 })]).size).toBe(0);
  });

  it('não elegível ou sem produtos não vira substituído', () => {
    expect(substituicoes([orc({ chave: 10, elegivel: false }), orc({ chave: 11, dia: '2026-11-03' })]).size).toBe(0);
    expect(substituicoes([orc({ chave: 10, produtos: [] }), orc({ chave: 11, dia: '2026-11-03' })]).size).toBe(0);
  });
});

describe('reconciliar', () => {
  it('marca o que a regra aponta e ainda não tem marca', () => {
    expect(reconciliar(new Map([[10, 11]]), [], new Set([10, 11]))).toEqual({ marcar: [[10, 11]], desfazer: [] });
  });

  it('substituto cancelado: a regra não aponta mais e a marca ROTINA é desfeita', () => {
    const marcas = [{ orcamento: 10, substituto: -5, origem: 'ROTINA' }];
    expect(reconciliar(new Map(), marcas, new Set([10, -5]))).toEqual({ marcar: [], desfazer: [10] });
  });

  it('aponta outro substituto: desfaz e marca de novo', () => {
    const marcas = [{ orcamento: 10, substituto: 11, origem: 'ROTINA' }];
    expect(reconciliar(new Map([[10, 12]]), marcas, new Set([10, 11, 12]))).toEqual({ marcar: [[10, 12]], desfazer: [10] });
  });

  it('marca BOTAO fica intocada; marca fora do universo também', () => {
    const marcas = [
      { orcamento: -1, substituto: -9, origem: 'BOTAO' },
      { orcamento: 20, substituto: 21, origem: 'ROTINA' },
    ];
    expect(reconciliar(new Map([[-1, -2]]), marcas, new Set([-1, -2]))).toEqual({ marcar: [], desfazer: [] });
  });
});
