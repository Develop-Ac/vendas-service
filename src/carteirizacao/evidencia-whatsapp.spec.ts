import { MensagemWhatsapp, nivelWhatsapp } from './evidencia-whatsapp';

const DESDE = new Date('2026-11-10T14:00:00Z');
const dia = (n: number) => new Date(DESDE.getTime() + n * 86_400_000);
const env = (n: number): MensagemWhatsapp => ({ direcao: 'ENVIADA', timestamp: dia(n) });
const rec = (n: number): MensagemWhatsapp => ({ direcao: 'RECEBIDA', timestamp: dia(n) });

describe('nivelWhatsapp', () => {
  it('os quatro níveis', () => {
    expect(nivelWhatsapp([], DESDE)).toBe('SEM_CONVERSA');
    expect(nivelWhatsapp([env(1), env(3)], DESDE)).toBe('SEM_RETORNO');
    expect(nivelWhatsapp([rec(1), env(2)], DESDE)).toBe('RESPONDEU_E_PAROU');
    // fora de ordem: a última no tempo é do cliente
    expect(nivelWhatsapp([rec(4), env(1)], DESDE)).toBe('ULTIMA_DO_CLIENTE');
  });

  it('mensagem depois dos 7 dias não conta', () => {
    expect(nivelWhatsapp([env(1), rec(7)], DESDE)).toBe('SEM_RETORNO');
    expect(nivelWhatsapp([rec(8)], DESDE)).toBe('SEM_CONVERSA');
  });

  it('mensagem antes do orçamento não conta', () => {
    expect(nivelWhatsapp([rec(-0.01), env(1)], DESDE)).toBe('SEM_RETORNO');
    expect(nivelWhatsapp([rec(-2)], DESDE)).toBe('SEM_CONVERSA');
  });
});
