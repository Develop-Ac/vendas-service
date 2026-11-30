import { SubstituicaoService } from './substituicao.service';
import { CarteirizacaoErpRepository } from './carteirizacao.erp.repository';
import { CarteirizacaoPrismaRepository } from './carteirizacao.prisma.repository';
import { OrcamentoService } from '../orcamento/orcamento.service';
import { hojeCuiabaYmd } from '../orcamento/orcamento.prisma.repository';
import { somarDias } from './supervisao.indicadores';

const HOJE = hojeCuiabaYmd();
const dia = (n: number) => somarDias(HOJE, -n);
/** created_at ao meio-dia de Cuiabá de `n` dias atrás. */
const criado = (n: number) => new Date(`${dia(n)}T12:00:00-04:00`);

type Celta = { orcamento: number; cli_codigo: number; emissao_ymd: string; fechou: boolean; nota: boolean };

function montar(op: {
  intranet?: Array<Record<string, unknown>>;
  celta?: Celta[];
  itensCelta?: Record<number, number[]>;
  nomes?: Record<number, string>;
  marcas?: Array<{ orcamento: number; orcamento_id: string | null; substituto: number; substituto_id?: string | null; origem: string; status_anterior: string | null }>;
  comDesfecho?: number[];
  cancelados?: string[];
}) {
  const erp = {
    pessoas: jest.fn(async () => (cli: number) => op.nomes?.[cli] ?? cli),
    orcamentosComFechamento: jest.fn(async (de: string, ate: string) =>
      (op.celta ?? []).filter((c) => c.emissao_ymd >= de && c.emissao_ymd <= ate),
    ),
    itensOrcamentosCelta: jest.fn(async (nums: number[]) => new Map(nums.map((n) => [n, op.itensCelta?.[n] ?? []]))),
  };
  const overlay = {
    marcasSubstituicao: jest.fn(async () => op.marcas ?? []),
    primeiroOrcamentoEm: jest.fn(async () => criado(20)),
    orcamentosParaSubstituicao: jest.fn(async () => op.intranet ?? []),
    orcamentosComDesfecho: jest.fn(async () => new Set(op.comDesfecho ?? [])),
    canceladosDesde: jest.fn(async () => new Set(op.cancelados ?? [])),
    descartarMotivos: jest.fn(async (chaves: number[]) => ({ count: chaves.length })),
    usuarioVendas: jest.fn(),
  };
  const orcamentos = {
    marcarSubstituidos: jest.fn(async (_lote: Array<{ orcamento: number }>) => undefined as void),
    restaurarSubstituidos: jest.fn(async () => [{}]),
  };
  const service = new SubstituicaoService(
    erp as unknown as CarteirizacaoErpRepository,
    overlay as unknown as CarteirizacaoPrismaRepository,
    orcamentos as unknown as OrcamentoService,
  );
  return { service, erp, overlay, orcamentos };
}

describe('SubstituicaoService.reclassificar', () => {
  it('Celta digitado na fila com posterior do mesmo nome (outro cadastro) é marcado só na tabela', async () => {
    const { service, erp, orcamentos, overlay } = montar({
      celta: [
        { orcamento: 1001, cli_codigo: 49255, emissao_ymd: dia(10), fechou: false, nota: false },
        { orcamento: 1002, cli_codigo: 49320, emissao_ymd: dia(8), fechou: false, nota: false },
      ],
      itensCelta: { 1001: [1, 2], 1002: [1, 2, 3] },
      nomes: { 49255: 'AUTO PECAS X', 49320: 'AUTO PECAS X' },
    });
    const r = await service.reclassificar();

    // Sem marca da rotina: a primeira execução lê desde o primeiro orçamento da intranet.
    expect(overlay.primeiroOrcamentoEm).toHaveBeenCalled();
    expect(r.desde).toBe(dia(20));
    expect(erp.itensOrcamentosCelta).toHaveBeenCalledWith([1001, 1002]);
    expect(orcamentos.marcarSubstituidos).toHaveBeenCalledWith(
      [{ orcamento: 1001, orcamento_id: null, status_anterior: null, substituto: 1002, substituto_id: null }],
      'ROTINA',
    );
    expect(r.marcados.celta).toBe(1);
    expect(orcamentos.restaurarSubstituidos).not.toHaveBeenCalled();
  });

  it('orçamento com motivo "preço" e posterior com metade dos produtos é marcado', async () => {
    const { service, orcamentos } = montar({
      intranet: [
        { id: 'a', numero: 10, celta_orcamento: null, status: 'PERDIDO', created_at: criado(6), cli_codigo: 7,
          desfecho_motivo: 'PRECO', itens: [1, 2, 3, 4].map((p) => ({ pro_codigo: p })) },
        { id: 'b', numero: 11, celta_orcamento: null, status: 'ENVIADO', created_at: criado(4), cli_codigo: 7,
          desfecho_motivo: null, itens: [1, 2, 9].map((p) => ({ pro_codigo: p })) },
      ],
    });
    const r = await service.reclassificar(dia(10));

    expect(orcamentos.marcarSubstituidos).toHaveBeenCalledWith(
      [{ orcamento: -10, orcamento_id: 'a', status_anterior: 'PERDIDO', substituto: -11, substituto_id: 'b' }],
      'ROTINA',
    );
    expect(r.marcados.com_motivo).toBe(1);
  });

  it('marca da rotina com substituto cancelado é desfeita', async () => {
    const { service, orcamentos, overlay } = montar({
      intranet: [
        { id: 'a', numero: 20, celta_orcamento: null, status: 'SUBSTITUIDO', created_at: criado(6), cli_codigo: 7,
          desfecho_motivo: null, itens: [{ pro_codigo: 1 }] },
        { id: 'b', numero: 21, celta_orcamento: null, status: 'CANCELADO', created_at: criado(4), cli_codigo: 7,
          desfecho_motivo: null, itens: [{ pro_codigo: 1 }] },
      ],
      marcas: [{ orcamento: -20, orcamento_id: 'a', substituto: -21, origem: 'ROTINA', status_anterior: 'ENVIADO' }],
    });
    const r = await service.reclassificar();

    // Com marca da rotina: relê só os últimos 15 dias.
    expect(overlay.primeiroOrcamentoEm).not.toHaveBeenCalled();
    expect(r.desde).toBe(dia(15));
    expect(orcamentos.restaurarSubstituidos).toHaveBeenCalledWith({ orcamento: { in: [-20] }, origem: 'ROTINA' });
    expect(orcamentos.marcarSubstituidos).not.toHaveBeenCalled();
    expect(r.desfeitos).toBe(1);
  });

  it('substituto cancelado desfaz a marca mesmo com o substituído fora da janela', async () => {
    const { service, orcamentos } = montar({
      marcas: [{ orcamento: -30, orcamento_id: 'a', substituto: -31, substituto_id: 'b', origem: 'ROTINA', status_anterior: 'ENVIADO' }],
      cancelados: ['b'],
    });
    await service.reclassificar();
    expect(orcamentos.restaurarSubstituidos).toHaveBeenCalledWith({ orcamento: { in: [-30] }, origem: 'ROTINA' });
  });

  it('lote que falha é gravado um a um, pulando só quem mudou de situação', async () => {
    const { service, orcamentos } = montar({
      intranet: [10, 12].flatMap((n, i) => [
        { id: `a${n}`, numero: n, celta_orcamento: null, status: 'ENVIADO', created_at: criado(6), cli_codigo: i,
          desfecho_motivo: null, itens: [{ pro_codigo: 1 }] },
        { id: `b${n}`, numero: n + 1, celta_orcamento: null, status: 'ENVIADO', created_at: criado(4), cli_codigo: i,
          desfecho_motivo: null, itens: [{ pro_codigo: 1 }] },
      ]),
    });
    orcamentos.marcarSubstituidos.mockImplementation(async (lote: Array<{ orcamento: number }>) => {
      if (lote.some((m) => m.orcamento === -10)) throw new Error('mudou');
    });
    const r = await service.reclassificar(dia(10));
    expect(r.marcados.enviado).toBe(1);
  });
});
