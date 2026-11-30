import { ErpApiService } from '../common/erp-api/erp-api.service';
import { CarteirizacaoErpRepository, OrcamentoIntranet } from './carteirizacao.erp.repository';

/** Orçamentos do Celta + vendas do período, como a erp-firebird-api devolve. */
function repoCom(
  orcsCelta: any[],
  vendas: Array<{ CLI_CODIGO: number; DT_EMISSAO: string }>,
  clientes: Array<{ CLI_CODIGO: number; CLI_NOME: string | null }> = [],
) {
  const erp = {
    consultar: jest.fn(async (recurso: string) =>
      recurso === 'orcamentos' ? orcsCelta : recurso === 'clientes' ? clientes : vendas,
    ),
  };
  return new CarteirizacaoErpRepository(erp as unknown as ErpApiService);
}

function intranet(over: Partial<OrcamentoIntranet>): OrcamentoIntranet {
  return {
    id: 'orc-500',
    numero: 500,
    created_at: new Date('2026-10-01T15:00:00Z'),
    cli_codigo: 7,
    cli_nome: 'CLI 7',
    rep_codigo: 10,
    total: 1000,
    status: 'ENVIADO',
    desfecho_em: null,
    ...over,
  };
}

describe('orçamentos com fechamento: Celta + intranet', () => {
  it('orçamento da intranet entra com chave negativa e a mesma inferência de venda', async () => {
    const repo = repoCom(
      [{ ORCAMENTO: 500, EMISSAO: '2026-10-01', CLI_CODIGO: 1, CLI_NOME: 'CLI 1', REP_CODIGO: 10, TOTAL: 300 }],
      [{ CLI_CODIGO: 8, DT_EMISSAO: '2026-10-03' }],
    );
    const r = await repo.orcamentosComFechamento('2026-09-25', '2026-10-05', 7, [
      intranet({ numero: 500 }),
      intranet({ numero: 501, cli_codigo: 8 }),
    ]);

    // Mesmo número 500 no Celta e na intranet: o sinal separa as duas chaves.
    expect(r.map((o) => [o.orcamento, o.origem])).toEqual([
      [500, 'CELTA'],
      [-500, 'INTRANET'],
      [-501, 'INTRANET'],
    ]);
    expect(r.find((o) => o.orcamento === -500)).toMatchObject({ numero_intranet: 500, fechou: false, emissao_ymd: '2026-10-01' });
    expect(r.find((o) => o.orcamento === -501)!.fechou).toBe(true); // cliente 8 comprou em 03/10
  });

  it('venda em outro cadastro do mesmo nome fecha o orçamento; homônimo de outro nome não', async () => {
    const orc = (n: number, cli: number) => ({ ORCAMENTO: n, EMISSAO: '2026-10-01', CLI_CODIGO: cli, CLI_NOME: null, REP_CODIGO: 10, TOTAL: 300 });
    const r = await repoCom(
      [orc(1, 49255), orc(2, 7)],
      [{ CLI_CODIGO: 49320, DT_EMISSAO: '2026-10-03' }],
      [
        { CLI_CODIGO: 49255, CLI_NOME: 'EVERALDO SESTREM' },
        { CLI_CODIGO: 49320, CLI_NOME: ' Everaldo Sestrem ' },
        { CLI_CODIGO: 7, CLI_NOME: 'OUTRO CLIENTE' },
      ],
    ).orcamentosComFechamento('2026-09-25', '2026-10-05', 3);
    expect(r.map((o) => [o.orcamento, o.fechou])).toEqual([[1, true], [2, false]]);
  });

  it('condicional do orçamento faturado fecha sem venda do cliente; API sem a nota do condicional cai na venda', async () => {
    const orc = (n: number, nfs: number | null) => ({ ORCAMENTO: n, EMISSAO: '2026-10-01', CLI_CODIGO: n, CLI_NOME: null, REP_CODIGO: 10, TOTAL: 300, NFS_CONDICIONAL: nfs });
    const r = await repoCom([orc(1, 586375), orc(2, null)], []).orcamentosComFechamento('2026-09-25', '2026-10-05', 3);
    expect(r.map((o) => [o.orcamento, o.fechou])).toEqual([[1, true], [2, false]]);
    expect(r.map((o) => o.nota)).toEqual([true, false]);

    const consultar = jest
      .fn()
      .mockRejectedValueOnce(new Error('relação condicional desconhecida'))
      .mockImplementation(async (recurso: string) =>
        recurso === 'orcamentos' ? [orc(1, null)] : recurso === 'nf-saida' ? [{ CLI_CODIGO: 1, DT_EMISSAO: '2026-10-02' }] : [],
      );
    const semNota = await new CarteirizacaoErpRepository({ consultar } as unknown as ErpApiService).orcamentosComFechamento('2026-09-25', '2026-10-05', 3);
    expect(semNota.map((o) => o.fechou)).toEqual([true]);
  });

  it('desfecho dado na tela de orçamento vale: FECHADO fechou, PERDIDO já tem motivo', async () => {
    const perdido = new Date('2026-10-04T12:00:00Z');
    const r = await repoCom([], []).orcamentosComFechamento('2026-09-25', '2026-10-05', 7, [
      intranet({ numero: 1, status: 'FECHADO' }),
      intranet({ numero: 2, status: 'PERDIDO', desfecho_em: perdido }),
    ]);
    expect(r.find((o) => o.numero_intranet === 1)!.fechou).toBe(true);
    expect(r.find((o) => o.numero_intranet === 2)).toMatchObject({ fechou: false, motivo_em: perdido });
  });

  it('orçamento do Celta marcado como substituído sai do funil (lista e conversão)', async () => {
    const orc = (n: number) => ({ ORCAMENTO: n, EMISSAO: '2026-10-01', CLI_CODIGO: n, CLI_NOME: null, REP_CODIGO: 10, TOTAL: 300 });
    const repo = repoCom([orc(1), orc(2)], []);
    const r = await repo.orcamentosComFechamento('2026-09-25', '2026-10-05', 3, [], new Set([1]));
    expect(r.map((o) => o.orcamento)).toEqual([2]);
    const semDesfecho = await repo.orcamentosSemDesfecho(3, 60, [], new Set([1]));
    expect(semDesfecho.map((o) => o.orcamento)).toEqual([2]);
  });

  it('o dia do orçamento da intranet é o de Cuiabá e respeita a janela de emissão', async () => {
    const r = await repoCom([], []).orcamentosComFechamento('2026-10-01', '2026-10-05', 7, [
      // 02h UTC de 01/10 ainda é 30/09 em Cuiabá: fora da janela.
      intranet({ numero: 1, created_at: new Date('2026-10-01T02:00:00Z') }),
      intranet({ numero: 2, created_at: new Date('2026-10-05T20:00:00Z') }),
      intranet({ numero: 3, created_at: new Date('2026-10-06T12:00:00Z') }),
    ]);
    expect(r.map((o) => o.numero_intranet)).toEqual([2]);
  });
});

describe('itens dos orçamentos do Celta', () => {
  it('agrupa por orçamento, ignora item cancelado e lê em lotes de 500', async () => {
    const consultar = jest.fn(async (_recurso: string, q: any) =>
      q.filtros[0].valor[0] === 1
        ? [
            { ORCAMENTO: 1, PRO_CODIGO: 10, CANCELADO: 'N' },
            { ORCAMENTO: 1, PRO_CODIGO: 11, CANCELADO: 'S ' },
            { ORCAMENTO: 2, PRO_CODIGO: 12, CANCELADO: null },
          ]
        : [{ ORCAMENTO: 501, PRO_CODIGO: 13, CANCELADO: 'N' }],
    );
    const repo = new CarteirizacaoErpRepository({ consultar } as unknown as ErpApiService);
    const nums = Array.from({ length: 501 }, (_, i) => i + 1);
    const r = await repo.itensOrcamentosCelta(nums);

    expect(consultar).toHaveBeenCalledTimes(2);
    expect(consultar.mock.calls.map(([recurso, q]) => [recurso, q.filtros[0].valor.length])).toEqual([
      ['orcamentos-itens', 500],
      ['orcamentos-itens', 1],
    ]);
    expect([...r]).toEqual([[1, [10]], [2, [12]], [501, [13]]]);
  });

  it('com valor: quantidade e total por item, cancelado fora, mesma leitura em lotes', async () => {
    const consultar = jest.fn(async (_recurso: string, q: any) =>
      q.filtros[0].valor[0] === 1
        ? [
            { ORCAMENTO: 1, PRO_CODIGO: 10, QUANTIDADE: 2, TOTAL: 150.5, CANCELADO: 'N' },
            { ORCAMENTO: 1, PRO_CODIGO: 11, QUANTIDADE: 1, TOTAL: 99, CANCELADO: 'S' },
          ]
        : [{ ORCAMENTO: 501, PRO_CODIGO: 13, QUANTIDADE: '3', TOTAL: '30', CANCELADO: null }],
    );
    const repo = new CarteirizacaoErpRepository({ consultar } as unknown as ErpApiService);
    const r = await repo.itensOrcamentosCeltaComValor(Array.from({ length: 501 }, (_, i) => i + 1));

    expect(consultar).toHaveBeenCalledTimes(2);
    expect(consultar.mock.calls[0][1]).toMatchObject({ empresa: 3, campos: expect.arrayContaining(['QUANTIDADE', 'TOTAL']) });
    expect([...r]).toEqual([
      [1, [{ pro_codigo: 10, quantidade: 2, total: 150.5 }]],
      [501, [{ pro_codigo: 13, quantidade: 3, total: 30 }]],
    ]);
  });
});

describe('grupos dos produtos', () => {
  it('mapeia produto → descrição do grupo, em lotes de 500, sem produto sem grupo', async () => {
    const consultar = jest.fn(async (_recurso: string, q: any) =>
      q.filtros[0].valor[0] === 1
        ? [{ PRO_CODIGO: 1, GRUPO: ' PARA-BRISAS ' }, { PRO_CODIGO: 2, GRUPO: null }]
        : [{ PRO_CODIGO: 501, GRUPO: 'ACESSORIOS' }],
    );
    const repo = new CarteirizacaoErpRepository({ consultar } as unknown as ErpApiService);
    const r = await repo.gruposDosProdutos([...Array.from({ length: 501 }, (_, i) => i + 1), 1]);

    expect(consultar.mock.calls.map(([recurso, q]) => [recurso, q.empresa, q.filtros[0].valor.length])).toEqual([
      ['produtos', 3, 500],
      ['produtos', 3, 1],
    ]);
    expect([...r]).toEqual([[1, 'PARA-BRISAS'], [501, 'ACESSORIOS']]);
  });
});
