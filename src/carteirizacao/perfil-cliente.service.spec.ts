import { ForbiddenException, NotFoundException, BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PerfilClienteService } from './perfil-cliente.service';
import { CarteirizacaoErpRepository } from './carteirizacao.erp.repository';
import { CarteirizacaoPrismaRepository } from './carteirizacao.prisma.repository';
import { CarteirizacaoSqlServerRepository } from './carteirizacao.sqlserver.repository';
import { CarteirizacaoService } from './carteirizacao.service';
import { somarDias } from './supervisao.indicadores';

const ATE = '2026-11-30';
const dia = (n: number) => somarDias(ATE, -n);

const GUARDADO = {
  cli_codigo: 7, cli_nome: 'AUTO X', rep_codigo: 5, rep_nome: 'ANA',
  janela_de: new Date('2026-09-01T00:00:00Z'), janela_ate: new Date('2026-11-30T00:00:00Z'),
  negociacoes: 8, ganhas: 1, valor_cotado: new Prisma.Decimal(1000), valor_fechado: new Prisma.Decimal(50), rotulo: 'SO_COTA',
  motivos: { PRECO: 4 }, whatsapp: { SEM_RETORNO: 7 }, calculado_em: new Date('2026-11-30T06:30:00Z'),
};

type Celta = { orcamento: number; cli_codigo: number; emissao_ymd: string; nota?: boolean; total?: number };

function montar(op: {
  celta: Celta[];
  itens?: Record<number, Array<{ pro_codigo: number; total: number }>>;
  marcas?: Array<{ orcamento: number; substituto: number }>;
  vendas?: Array<{ cli_codigo: number; pro_codigo: number; dia: string; liquido?: number }>;
  biFora?: boolean;
}) {
  const erp = {
    pessoas: jest.fn(async () => (cli: number) => cli),
    orcamentosComFechamento: jest.fn(async (de: string, ate: string) =>
      op.celta
        .filter((c) => c.emissao_ymd >= de && c.emissao_ymd <= ate)
        .map((c) => ({
          orcamento: c.orcamento,
          origem: 'CELTA' as const,
          numero_intranet: null,
          intranet_id: null,
          emissao: new Date(c.emissao_ymd),
          emissao_ymd: c.emissao_ymd,
          cli_codigo: c.cli_codigo,
          cli_nome: null,
          total: c.total ?? 100,
          nota: !!c.nota,
          fechou: false,
        })),
    ),
    itensOrcamentosCeltaComValor: jest.fn(async (nums: number[]) => new Map(nums.map((n) => [n, op.itens?.[n] ?? []]))),
    gruposDosProdutos: jest.fn(async () => new Map<number, string>()),
  };
  const overlay = {
    orcamentosParaSubstituicao: jest.fn(async () => []),
    marcasSubstituicao: jest.fn(async () => op.marcas ?? []),
    motivosPorChave: jest.fn(async () => new Map<number, string>()),
    itensOrcamentosIntranet: jest.fn(async () => new Map()),
    mensagensWhatsappDesde: jest.fn(async () => new Map()),
    gravarPerfis: jest.fn(async () => []),
    usuarioVendas: jest.fn(async (id?: string) =>
      id === 'gestor' ? { setor: 'VENDAS', vendas_hub_inicial: 'SUPERVISAO_ATACADO' } : id === 'vendedor' ? { setor: 'VENDAS', vendas_hub_inicial: 'ATACADO' } : null,
    ),
    perfis: jest.fn(async () => [GUARDADO]),
    perfil: jest.fn(async (cli: number) => (cli === 7 ? { ...GUARDADO, nao_ganhas: [], grupos: [] } : null)),
  };
  const sql = {
    vendasClienteProdutoDia: jest.fn(async () => {
      if (op.biFora) throw new Error('BI fora');
      return (op.vendas ?? []).map((v) => ({ quantidade: 1, liquido: 1, ...v }));
    }),
  };
  const carteirizacao = {
    orcamentosIntranetAtacado: jest.fn(async () => []),
    snapshotCarteira: jest.fn(async () => [{ cli_codigo: 7, cli_nome: 'AUTO X', rep_codigo: 5, rep_nome: 'ANA' }]),
  };
  const service = new PerfilClienteService(
    erp as unknown as CarteirizacaoErpRepository,
    overlay as unknown as CarteirizacaoPrismaRepository,
    sql as unknown as CarteirizacaoSqlServerRepository,
    carteirizacao as unknown as CarteirizacaoService,
  );
  return { service, erp, overlay };
}

describe('PerfilClienteService.calcular', () => {
  it('substituído não conta como negociação e empresta a data ao primeiro dia', async () => {
    const { service, overlay } = montar({
      celta: [
        { orcamento: 1001, cli_codigo: 7, emissao_ymd: dia(20) },
        { orcamento: 1002, cli_codigo: 7, emissao_ymd: dia(10) },
      ],
      itens: { 1002: [{ pro_codigo: 1, total: 50 }] },
      marcas: [{ orcamento: 1001, substituto: 1002 }],
      // Vendido entre o substituído e o substituto: só conta pela data emprestada.
      vendas: [{ cli_codigo: 7, pro_codigo: 1, dia: dia(15) }],
    });
    const r = await service.calcular({ ate: ATE });

    expect(r.clientes).toBe(1);
    const [linhas] = overlay.gravarPerfis.mock.calls[0] as unknown as [Array<Record<string, unknown>>];
    expect(linhas[0]).toMatchObject({ cli_codigo: 7, cli_nome: 'AUTO X', rep_codigo: 5, negociacoes: 1, valor_fechado: 50 });
  });

  it('cliente com 5 negociações sem venda sai SO_COTA no resumo', async () => {
    const { service } = montar({
      celta: [1, 2, 3, 4, 5].map((n) => ({ orcamento: 2000 + n, cli_codigo: 7, emissao_ymd: dia(n * 10) })),
      itens: Object.fromEntries([1, 2, 3, 4, 5].map((n) => [2000 + n, [{ pro_codigo: n, total: 10 }]])),
    });
    const r = await service.calcular({ ate: ATE });
    expect(r.janela).toEqual({ de: dia(90), ate: ATE });
    expect(r.resumo).toEqual({ SO_COTA: 1, NAO_RESPONDE: 0, COMPRA_POUCO: 0, sem_rotulo: 0 });
  });

  it('gravar: false não grava', async () => {
    const { service, overlay } = montar({ celta: [{ orcamento: 3001, cli_codigo: 7, emissao_ymd: dia(10) }] });
    const r = await service.calcular({ ate: ATE, gravar: false });
    expect(r.resumo.sem_rotulo).toBe(1);
    expect(overlay.gravarPerfis).not.toHaveBeenCalled();
  });

  it('BI fora: lança sem gravar', async () => {
    const { service, overlay } = montar({ celta: [{ orcamento: 3001, cli_codigo: 7, emissao_ymd: dia(10) }], biFora: true });
    await expect(service.calcular({ ate: ATE })).rejects.toThrow('BI fora');
    expect(overlay.gravarPerfis).not.toHaveBeenCalled();
  });
});

describe('PerfilClienteService: rotas da gestão', () => {
  it('vendedor e usuário desconhecido levam 403 nas três rotas', async () => {
    const { service, overlay } = montar({ celta: [] });
    for (const u of ['vendedor', undefined]) {
      await expect(service.listar(u)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.detalhe(u, 7)).rejects.toBeInstanceOf(ForbiddenException);
      await expect(service.recalcular(u, { gravar: true })).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(overlay.perfis).not.toHaveBeenCalled();
    expect(overlay.gravarPerfis).not.toHaveBeenCalled();
  });

  it('gestão recebe a lista com as taxas calculadas na leitura e o resumo por rótulo', async () => {
    const { service } = montar({ celta: [] });
    const r = await service.listar('gestor');
    expect(r).toEqual({
      calculado_em: GUARDADO.calculado_em,
      janela: { de: '2026-09-01', ate: '2026-11-30' },
      resumo: { SO_COTA: 1, NAO_RESPONDE: 0, COMPRA_POUCO: 0, sem_rotulo: 0 },
      clientes: [{
        cli_codigo: 7, cli_nome: 'AUTO X', rep_codigo: 5, rep_nome: 'ANA', negociacoes: 8, ganhas: 1, taxa_fechamento_pct: 12.5,
        valor_cotado: 1000, valor_fechado: 50, valor_fechado_pct: 5, rotulo: 'SO_COTA',
      }],
    });
  });

  it('gestão recebe o detalhe; cliente sem perfil = 404', async () => {
    const { service } = montar({ celta: [] });
    const r = await service.detalhe('gestor', 7);
    expect(r).toMatchObject({ cli_codigo: 7, taxa_fechamento_pct: 12.5, motivos: { PRECO: 4 }, whatsapp: { SEM_RETORNO: 7 }, nao_ganhas: [], grupos: [] });
    await expect(service.detalhe('gestor', 99)).rejects.toBeInstanceOf(NotFoundException);
  });

  it('recalcular com gravar=false não grava; data fora de AAAA-MM-DD = 400', async () => {
    const { service, overlay } = montar({ celta: [{ orcamento: 3001, cli_codigo: 7, emissao_ymd: dia(10) }] });
    const r = await service.recalcular('gestor', { ate: ATE, gravar: false });
    expect(r.clientes).toBe(1);
    expect(overlay.gravarPerfis).not.toHaveBeenCalled();
    await expect(service.recalcular('gestor', { de: '30/11/2026' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it('recalcular recusa de depois de ate e janela acima de 180 dias, sem gravar', async () => {
    const { service, overlay } = montar({ celta: [] });
    await expect(service.recalcular('gestor', { de: '2026-12-01', ate: '2026-11-01' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(service.recalcular('gestor', { de: '2000-01-01', ate: ATE })).rejects.toBeInstanceOf(BadRequestException);
    expect(overlay.gravarPerfis).not.toHaveBeenCalled();
  });
});

describe('PerfilClienteService: janela de venda', () => {
  it('orçamento com a janela de venda aberta não entra como negociação', async () => {
    const { service, erp } = montar({ celta: [{ orcamento: 4001, cli_codigo: 7, emissao_ymd: dia(3) }] });
    const r = await service.calcular({ ate: ATE, gravar: false });
    expect(r.clientes).toBe(0);
    expect(erp.orcamentosComFechamento).toHaveBeenCalledTimes(1);
  });
});
