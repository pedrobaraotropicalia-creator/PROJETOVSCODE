import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// faz o papel do Cloud Storage: objetos com geração e a gravação condicional (ifGenerationMatch), que é do que a trava depende
const objetos = new Map<string, { geracao: number; corpo: string }>();
let contador = 1;
let falhas = 0; // quantos pedidos seguintes respondem 503
let perderResposta = false; // a próxima gravação entra, mas a resposta não chega
const bucket = createServer((req, res) => {
  let corpo = '';
  req.on('data', (parte) => { corpo += parte; }).on('end', () => {
    const url = new URL(req.url!, 'http://x');
    const json = (status: number, dados: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(dados));
    if (falhas > 0) { falhas--; return json(503, {}); }
    if (req.method === 'POST') {
      const nome = url.searchParams.get('name')!;
      if (String(objetos.get(nome)?.geracao ?? 0) !== url.searchParams.get('ifGenerationMatch')) return json(412, {});
      objetos.set(nome, { geracao: ++contador, corpo });
      if (perderResposta) { perderResposta = false; return void req.socket.destroy(); }
      return json(200, { generation: String(contador) });
    }
    const nome = decodeURIComponent(url.pathname.split('/o/')[1] ?? '');
    if (req.method === 'DELETE') { objetos.delete(nome); return res.writeHead(204).end(); }
    if (!nome) {
      const prefixo = url.searchParams.get('prefix')!;
      const nomes = [...objetos.keys()].filter((item) => item.startsWith(prefixo));
      if (!url.searchParams.get('delimiter')) return json(200, { items: nomes.map((name) => ({ name })) });
      return json(200, { prefixes: [...new Set(nomes.map((item) => `${prefixo}${item.slice(prefixo.length).split('/')[0]}/`))] });
    }
    const objeto = objetos.get(nome);
    const geracao = url.searchParams.get('generation');
    if (!objeto || (geracao && geracao !== String(objeto.geracao))) return json(404, {});
    return url.searchParams.get('alt') === 'media' ? res.writeHead(200).end(objeto.corpo) : json(200, { generation: String(objeto.geracao) });
  });
});
let modulo: typeof import('./trava');
beforeAll(async () => {
  await new Promise<void>((pronto) => bucket.listen(0, '127.0.0.1', pronto));
  process.env.STORAGE_EMULATOR_HOST = `127.0.0.1:${(bucket.address() as AddressInfo).port}`;
  process.env.LITESTREAM_BUCKET = 'teste';
  modulo = await import('./trava');
});
afterAll(() => { bucket.close(); delete process.env.STORAGE_EMULATOR_HOST; });
beforeEach(() => { objetos.clear(); falhas = 0; perderResposta = false; });

const valendo = () => JSON.parse(objetos.get('trava.json')!.corpo) as { dona: string; caminho: string; anteriores: { caminho: string; ate: string }[] };
// uma instância que já assumiu; o envio grava o banco no caminho dela, como o Litestream
async function instancia(envia = true) {
  const posse = await modulo.assumir();
  const trava = new modulo.Trava(posse, async () => { if (envia) objetos.set(`${posse.destino}/ltx/0/1.ltx`, { geracao: ++contador, corpo: '' }); return true; });
  return { posse, trava };
}

describe('trava de instância', () => {
  it('a primeira restaura da cópia antiga e, publicada, a seguinte restaura da cópia dela', async () => {
    const a = await instancia();
    expect(a.posse.origem).toBe('caixa');
    expect(valendo().caminho).toBe('caixa');
    expect(await a.trava.publicar()).toBe(true);
    expect(valendo()).toMatchObject({ dona: a.posse.id, caminho: a.posse.destino, anteriores: [{ caminho: 'caixa' }] });
    expect(await a.trava.minha()).toBe(true);
    expect((await instancia()).posse.origem).toBe(a.posse.destino);
  });

  it('quem perde a trava não confirma mais nada nem publica a própria cópia', async () => {
    const a = await instancia(); await a.trava.publicar();
    const b = await instancia();
    expect(await a.trava.minha()).toBe(false);
    expect(await b.trava.publicar()).toBe(true);
    expect(await b.trava.minha()).toBe(true);
    const c = await instancia(); const d = await instancia();
    expect(await c.trava.publicar()).toBe(false);
    expect(c.trava.perdida).toBe(true);
    expect(d.posse.origem).toBe(b.posse.destino);
    expect(valendo().dona).toBe(d.posse.id);
  });

  it('uma partida que morre antes de publicar não muda a cópia que vale', async () => {
    const a = await instancia(); await a.trava.publicar();
    for (let i = 0; i < 5; i++) await instancia();
    expect((await instancia()).posse.origem).toBe(a.posse.destino);
  });

  it('várias ao mesmo tempo: só uma fica com a trava', async () => {
    const todas = await Promise.all(Array.from({ length: 6 }, () => instancia()));
    const publicadas = await Promise.all(todas.map(({ trava }) => trava.publicar()));
    expect(publicadas.filter(Boolean)).toHaveLength(1);
    expect(valendo().dona).toBe(todas[publicadas.indexOf(true)].posse.id);
  });

  it('não publica uma cópia vazia, mesmo que o Litestream diga que enviou', async () => {
    const erro = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { trava } = await instancia(false);
    expect(await trava.publicar()).toBe(false);
    expect(trava.perdida).toBe(false);
    expect(valendo().caminho).toBe('caixa');
    expect(erro).toHaveBeenCalledWith(expect.stringContaining('vazia'));
    erro.mockRestore();
  });

  it('aguenta falha passageira do bucket e a resposta perdida de uma troca que entrou', async () => {
    falhas = 2;
    const a = await instancia();
    perderResposta = true;
    expect(await a.trava.publicar()).toBe(true);
    expect(await a.trava.minha()).toBe(true);
    expect(valendo().caminho).toBe(a.posse.destino);
  });

  it('conferir durante a publicação não é confundido com perda', async () => {
    const { trava } = await instancia();
    const [publicou, ...conferidas] = await Promise.all([trava.publicar(), ...Array.from({ length: 20 }, () => trava.minha())]);
    expect(publicou).toBe(true);
    expect(conferidas.every(Boolean)).toBe(true);
    expect(await trava.minha()).toBe(true);
  });

  it('sem o objeto da trava mas com cópias, não sobe com o banco antigo', async () => {
    const a = await instancia(); await a.trava.publicar();
    objetos.delete('trava.json');
    await expect(modulo.assumir()).rejects.toThrow('trava.json');
  });

  it('sem trava, sobe num bucket vazio ou com a cópia antiga, e recusa um bucket com outros arquivos', async () => {
    objetos.set('outra/ltx/0/1.ltx', { geracao: ++contador, corpo: '' });
    await expect(modulo.assumir()).rejects.toThrow('LITESTREAM_BUCKET');
    objetos.set('caixa/ltx/0/1.ltx', { geracao: ++contador, corpo: '' });
    expect((await modulo.assumir()).origem).toBe('caixa');
  });

  it('a limpeza apaga só o que deixou de valer há mais de uma semana', async () => {
    const dias = (n: number) => new Date(Date.now() - n * 86400_000).toISOString();
    const pasta = (n: number, nome: string) => `copias/${dias(n).replace(/[-:]|\.\d+/g, '')}-${nome}`;
    const [atual, recente, vencida, abandonada, nova] = [pasta(40, 'atual'), pasta(30, 'recente'), pasta(30, 'vencida'), pasta(20, 'abandonada'), pasta(1, 'nova')];
    for (const caminho of [atual, recente, vencida, abandonada, nova, 'caixa']) objetos.set(`${caminho}/ltx/9/1.ltx`, { geracao: ++contador, corpo: '' });
    objetos.set('trava.json', { geracao: ++contador, corpo: JSON.stringify({ dona: 'x', caminho: atual, anteriores: [{ caminho: vencida, ate: dias(8) }, { caminho: recente, ate: dias(2) }] }) });
    const { trava, posse } = await instancia(); await trava.publicar();
    const restantes = () => [...objetos.keys()].filter((nome) => nome.endsWith('.ltx')).map((nome) => nome.split('/ltx')[0]).sort();
    await vi.waitFor(() => expect(restantes()).toEqual(['caixa', atual, recente, nova, posse.destino].sort()));
  });
});
