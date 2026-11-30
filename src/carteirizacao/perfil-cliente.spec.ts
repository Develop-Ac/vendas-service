import {
  CORTES_PERFIL,
  NegociacaoPerfil,
  ganhou,
  montarPerfil,
  rotulo,
  situacaoGrupo,
  valorFechado,
  VendasCliente,
} from './perfil-cliente';

const neg = (over: Partial<NegociacaoPerfil> & { orcamento: number }): NegociacaoPerfil => ({
  origem: 'CELTA',
  numero: over.orcamento,
  emissao: '2026-11-02',
  primeiro_dia: '2026-11-02',
  total: 100,
  nota: false,
  itens: [{ pro_codigo: 1, total: 100 }],
  motivo: null,
  whatsapp: 'SEM_CONVERSA',
  ...over,
});
const semVenda: VendasCliente = new Map();
const base = { negociacoes: 5, ganhas: 0, valor_cotado: 1000, valor_fechado: 0, sem_resposta: 0 };

describe('rotulo', () => {
  it('4 negociações não rotula; 5 com 0 fechadas = SO_COTA', () => {
    expect(rotulo({ ...base, negociacoes: 4 })).toBeNull();
    expect(rotulo(base)).toBe('SO_COTA');
  });

  it('ordem SO_COTA → NAO_RESPONDE → COMPRA_POUCO', () => {
    // 0 de 10 fechadas, mesmo com 5 sem resposta e valor baixo: SO_COTA vem primeiro
    expect(rotulo({ ...base, negociacoes: 10, sem_resposta: 5 })).toBe('SO_COTA');
    // 1 de 10 fechadas (10%), 3 de 9 não ganhas sem resposta (33%), valor 5%: NAO_RESPONDE antes de COMPRA_POUCO
    expect(rotulo({ ...base, negociacoes: 10, ganhas: 1, sem_resposta: 3, valor_fechado: 50 })).toBe('NAO_RESPONDE');
    expect(rotulo({ ...base, negociacoes: 10, ganhas: 1, sem_resposta: 0, valor_fechado: 50 })).toBe('COMPRA_POUCO');
    expect(rotulo({ ...base, negociacoes: 10, ganhas: 1, sem_resposta: 0, valor_fechado: 100 })).toBeNull();
  });

  it('NAO_RESPONDE com só 2 não rotula, mesmo passando de 30%', () => {
    expect(rotulo({ ...base, ganhas: 3, sem_resposta: 2, valor_fechado: 500 })).toBeNull();
  });
});

describe('ganhou', () => {
  const itens = [1, 2, 3, 4].map((p) => ({ pro_codigo: p, total: 10 }));

  it('nota pelo número ganha sem olhar as vendas', () => {
    expect(ganhou(neg({ orcamento: 1, nota: true }), itens, semVenda)).toBe(true);
  });

  it('metade dos produtos em nota até +7 dias ganha; 8º dia não conta', () => {
    const vendas: VendasCliente = new Map([[1, ['2026-11-05']], [2, ['2026-11-09']]]);
    expect(ganhou(neg({ orcamento: 1 }), itens, vendas)).toBe(true);
    const tarde: VendasCliente = new Map([[1, ['2026-11-05']], [2, ['2026-11-10']]]);
    expect(ganhou(neg({ orcamento: 1 }), itens, tarde)).toBe(false);
  });

  it('49% dos produtos não ganha', () => {
    const cem = Array.from({ length: 100 }, (_, p) => ({ pro_codigo: p, total: 1 }));
    const vendas: VendasCliente = new Map(Array.from({ length: 49 }, (_, p) => [p, ['2026-11-03']] as [number, string[]]));
    expect(ganhou(neg({ orcamento: 1 }), cem, vendas)).toBe(false);
    vendas.set(49, ['2026-11-03']);
    expect(ganhou(neg({ orcamento: 1 }), cem, vendas)).toBe(true);
  });
});

describe('valorFechado', () => {
  it('soma o valor cotado dos itens vendidos do primeiro orçamento até 7 dias depois do último', () => {
    const itens = [{ pro_codigo: 1, total: 30 }, { pro_codigo: 2, total: 70 }];
    const vendas: VendasCliente = new Map([[1, ['2026-10-28']], [2, ['2026-11-10']]]);
    expect(valorFechado(itens, vendas, '2026-10-28', '2026-11-02')).toBe(30);
    expect(valorFechado(itens, vendas, '2026-10-29', '2026-11-03')).toBe(70);
  });
});

describe('situacaoGrupo', () => {
  const g = { comprou6m: false, cotados: 0, vendidos: 0, top15: false };
  it('COMPRA → COTA_E_PERDE → NUNCA_COTOU (só top 15) → não lista', () => {
    expect(situacaoGrupo({ ...g, comprou6m: true, cotados: 3 })).toBe('COMPRA');
    expect(situacaoGrupo({ ...g, cotados: 3 })).toBe('COTA_E_PERDE');
    expect(situacaoGrupo({ ...g, cotados: 2 })).toBeNull();
    expect(situacaoGrupo({ ...g, cotados: 5, vendidos: 1 })).toBeNull(); // 20% vendidos
    expect(situacaoGrupo({ ...g, top15: true })).toBe('NUNCA_COTOU');
    expect(situacaoGrupo(g)).toBeNull();
  });
});

describe('montarPerfil', () => {
  const grupoDe = new Map<number, string>([
    [1, 'PARA-BRISA'],
    [2, 'PARA-BRISA'],
    [3, 'PARA-BRISA'],
    [10, 'BORRACHA'],
    [11, 'BORRACHA'],
    [20, 'PALHETA'],
    [30, 'RETROVISOR'],
  ]);
  const ate = '2026-11-22';

  it('5 negociações sem venda = SO_COTA, com motivos, whatsapp e não ganhas', () => {
    const negs = [1, 2, 3, 4, 5].map((o) =>
      neg({ orcamento: o, motivo: o <= 3 ? 'SEM_RESPOSTA' : null, whatsapp: o === 1 ? 'SEM_RETORNO' : 'SEM_CONVERSA' }),
    );
    const p = montarPerfil(negs, semVenda, grupoDe, new Set(), ate);
    expect(p).toMatchObject({ negociacoes: 5, ganhas: 0, valor_cotado: 500, valor_fechado: 0, rotulo: 'SO_COTA' });
    expect(p.motivos).toEqual({ SEM_RESPOSTA: 3, SEM_APONTAMENTO: 2 });
    expect(p.whatsapp).toEqual({ SEM_RETORNO: 1, RESPONDEU_E_PAROU: 0, ULTIMA_DO_CLIENTE: 0, SEM_CONVERSA: 4 });
    expect(p.nao_ganhas).toHaveLength(5);
    expect(p.nao_ganhas[0]).toEqual({
      orcamento: 1, origem: 'CELTA', numero: 1, emissao: '2026-11-02', total: 100, motivo: 'SEM_RESPOSTA', whatsapp: 'SEM_RETORNO',
    });
  });

  it('negociação fechada só com outros itens: vendido e valor fechado contam por item', () => {
    // fechou pela nota com o produto 10; os para-brisas 1, 2, 3 não saíram
    const negs = [
      neg({
        orcamento: 7,
        nota: true,
        itens: [{ pro_codigo: 1, total: 100 }, { pro_codigo: 2, total: 200 }, { pro_codigo: 3, total: 300 }, { pro_codigo: 10, total: 50 }],
      }),
      neg({ orcamento: 8, motivo: 'PRECO', itens: [{ pro_codigo: 1, total: 120 }] }),
    ];
    const vendas: VendasCliente = new Map([[10, ['2026-11-04']]]);
    const p = montarPerfil(negs, vendas, grupoDe, new Set(), ate);
    expect(p.ganhas).toBe(1);
    expect(p.valor_fechado).toBe(50);
    expect(p.grupos.find((g) => g.grupo === 'PARA-BRISA')).toEqual({
      grupo: 'PARA-BRISA', situacao: 'COTA_E_PERDE', itens_cotados: 3, itens_vendidos: 0, valor_perdido: 720, motivo_frequente: 'PRECO',
    });
    // BORRACHA tem nota nos 6 meses
    expect(p.grupos.find((g) => g.grupo === 'BORRACHA')?.situacao).toBe('COMPRA');
  });

  it('nota em 6 meses = COMPRA; top 15 nunca cotado = NUNCA_COTOU; fora do top nunca cotado não lista', () => {
    const vendas: VendasCliente = new Map([[11, ['2026-06-01']], [30, ['2026-05-21']]]);
    const p = montarPerfil([], vendas, grupoDe, new Set(['PALHETA', 'BORRACHA']), ate);
    const porGrupo = Object.fromEntries(p.grupos.map((g) => [g.grupo, g.situacao]));
    // RETROVISOR comprou antes dos 6 meses e não é top: não lista
    expect(porGrupo).toEqual({ BORRACHA: 'COMPRA', PALHETA: 'NUNCA_COTOU' });
    expect(p.rotulo).toBeNull();
  });
});

it('cortes padrão do spec', () => {
  expect(CORTES_PERFIL).toMatchObject({ janelaDias: 90, vendaDias: 7, minNegociacoes: 5, gruposTop: 15 });
});
