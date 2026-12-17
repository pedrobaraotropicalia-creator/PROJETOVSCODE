import { randomBytes } from 'node:crypto';

// Trava de instância no Cloud Storage. O Cloud Run às vezes mantém duas instâncias no ar, mesmo com o máximo em 1, e as duas copiavam
// o banco para o mesmo caminho do bucket: uma sobrescrevia o que a outra já tinha confirmado (aconteceu três vezes em dezembro de 2026).
// Agora cada instância copia para um caminho só dela, e o objeto trava.json diz quem é a dona e qual cópia vale. Ele só é trocado com
// ifGenerationMatch (compara e troca atômico), e o número da geração é a prova de posse: se mudou, outra instância assumiu.
// A ordem garante que nada confirmado se perde: quem chega assume a trava ANTES de restaurar, e quem atende uma escrita confere a trava
// DEPOIS de enviá-la ao bucket e antes de responder. Se a resposta saiu, o envio veio antes da troca e está na cópia restaurada.

// caminho: a cópia que vale; anteriores: as que já valeram e até quando (para restaurar um momento passado e para a limpeza)
type Conteudo = { dona: string; caminho: string; anteriores: { caminho: string; ate: string }[] };
export type Posse = { id: string; geracao: string; origem: string; destino: string };

const OBJETO = 'trava.json';
const PASTA = 'copias/';
// a cópia única de antes da trava, de onde sai a primeira restauração; nunca é apagada pela limpeza
export const CAMINHO_ANTIGO = 'caixa';
const DIAS_GUARDADOS = 7;
const emulador = process.env.STORAGE_EMULATOR_HOST;
const raiz = emulador ? `http://${emulador.replace(/^https?:\/\//, '')}` : 'https://storage.googleapis.com';
const balde = () => encodeURIComponent(process.env.LITESTREAM_BUCKET ?? '');
const esperar = (ms: number) => new Promise((pronto) => setTimeout(pronto, ms));

// token da conta de serviço do Cloud Run, pelo servidor de metadados; renovado um minuto antes de vencer
let token = { valor: '', vence: 0 };
async function autorizacao(): Promise<Record<string, string>> {
  if (emulador) return {};
  if (Date.now() >= token.vence) {
    const resposta = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', { headers: { 'Metadata-Flavor': 'Google' }, signal: AbortSignal.timeout(3000) });
    if (!resposta.ok) throw new Error(`Servidor de metadados respondeu ${resposta.status}.`);
    const { access_token, expires_in } = await resposta.json() as { access_token: string; expires_in: number };
    token = { valor: access_token, vence: Date.now() + (expires_in - 60) * 1000 };
  }
  return { Authorization: `Bearer ${token.valor}` };
}
// falha de rede, 429 (o Cloud Storage aceita cerca de uma troca por segundo no mesmo objeto) e 5xx são tentados de novo
async function gcs(caminho: string, opcoes: RequestInit = {}, tentativas = 4) {
  for (let tentativa = 1; ; tentativa++) {
    const resposta = await autorizacao().then((cabecalho) => fetch(`${raiz}${caminho}`, { ...opcoes, headers: { ...opcoes.headers, ...cabecalho }, signal: AbortSignal.timeout(4000) })).catch((erro: Error) => erro);
    const passageira = resposta instanceof Error || resposta.status === 429 || resposta.status >= 500;
    if (!passageira) return resposta;
    if (tentativa >= tentativas) throw resposta instanceof Error ? resposta : new Error(`Cloud Storage respondeu ${resposta.status}.`);
    await esperar(400 * tentativa);
  }
}
const exigir = (resposta: Response, oque: string) => { if (!resposta.ok) throw new Error(`Cloud Storage respondeu ${resposta.status} ao ${oque}.`); return resposta; };

async function geracaoAtual(tentativas?: number) {
  const resposta = await gcs(`/storage/v1/b/${balde()}/o/${OBJETO}?fields=generation`, {}, tentativas);
  if (resposta.status === 404) return null;
  return String((await exigir(resposta, 'conferir a trava').json() as { generation: string }).generation);
}
// o conteúdo é lido pela geração exata, para não misturar a geração de uma troca com o conteúdo de outra
async function ler(): Promise<{ geracao: string; conteudo: Conteudo } | null> {
  for (let tentativa = 0; tentativa < 10; tentativa++) {
    const geracao = await geracaoAtual();
    if (geracao === null) return null;
    const resposta = await gcs(`/storage/v1/b/${balde()}/o/${OBJETO}?alt=media&generation=${geracao}`);
    if (resposta.status === 404) continue;
    return { geracao, conteudo: await exigir(resposta, 'ler a trava').json() as Conteudo };
  }
  throw new Error('A trava mudou a cada leitura.');
}
// devolve a geração nova, ou null quando outra instância trocou antes ('0' = só se o objeto ainda não existe)
async function trocar(geracao: string, conteudo: Conteudo) {
  const resposta = await gcs(`/upload/storage/v1/b/${balde()}/o?uploadType=media&name=${OBJETO}&ifGenerationMatch=${geracao}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(conteudo) });
  if (resposta.status !== 412) return String((await exigir(resposta, 'trocar a trava').json() as { generation: string }).generation);
  // uma tentativa anterior pode ter gravado e só a resposta ter se perdido: nesse caso o conteúdo é exatamente o nosso
  const atual = await ler();
  return atual && JSON.stringify(atual.conteudo) === JSON.stringify(conteudo) ? atual.geracao : null;
}
async function listar(prefixo: string, pastas: boolean) {
  const nomes: string[] = [];
  let pagina = '';
  do {
    const corpo = await exigir(await gcs(`/storage/v1/b/${balde()}/o?prefix=${encodeURIComponent(prefixo)}${pastas ? '&delimiter=%2F' : ''}${pagina ? `&pageToken=${encodeURIComponent(pagina)}` : ''}`), 'listar as cópias').json() as { items?: { name: string }[]; prefixes?: string[]; nextPageToken?: string };
    nomes.push(...(pastas ? corpo.prefixes ?? [] : (corpo.items ?? []).map((item) => item.name)));
    pagina = corpo.nextPageToken ?? '';
  } while (pagina);
  return nomes;
}

// sem a trava, só é normal partir da cópia antiga ou de um bucket vazio
async function partidaSuspeita() {
  // alguém apagou a trava: partir da cópia antiga traria um banco velho sem ninguém notar
  if ((await listar(PASTA, true)).length) return `O bucket tem cópias em ${PASTA} mas não tem ${OBJETO}: restaure o objeto antes de subir o sistema (README, Trava de instância).`;
  // a primeira restauração pode não achar cópia (iniciar.sh), mas com outros dados no bucket subir vazio esconderia um engano
  if (!(await listar(`${CAMINHO_ANTIGO}/`, false)).length && (await listar('', false)).length) return `O bucket tem arquivos, mas nenhuma cópia em ${CAMINHO_ANTIGO}/: confira LITESTREAM_BUCKET.`;
  return null;
}

/** Na partida, antes de restaurar: passa a ser a dona. A cópia que vale continua a mesma até publicar(), então uma instância que
 * morre no meio da partida não deixa a trava apontando para uma cópia vazia. */
export async function assumir(): Promise<Posse> {
  const agora = new Date();
  const id = `${agora.toISOString().replace(/[-:]|\.\d+/g, '')}-${randomBytes(4).toString('hex')}`;
  for (let tentativa = 0; tentativa < 20; tentativa++) {
    const atual = await ler();
    const problema = atual ? null : await partidaSuspeita();
    if (problema) {
      // outra instância pode ter criado a trava entre a leitura e a listagem: aí não há nada de errado, é só ler de novo
      if ((await geracaoAtual()) !== null) continue;
      throw new Error(problema);
    }
    const origem = atual?.conteudo.caminho ?? CAMINHO_ANTIGO;
    const geracao = await trocar(atual?.geracao ?? '0', { dona: id, caminho: origem, anteriores: atual?.conteudo.anteriores ?? [] });
    if (geracao) return { id, geracao, origem, destino: `${PASTA}${id}` };
    await esperar(100 + Math.random() * 300);
  }
  throw new Error('Não foi possível assumir a trava: outras instâncias a trocam sem parar.');
}

export class Trava {
  private publicada: Promise<boolean> | null = null;
  private conferidaEm = 0;
  perdida = false;
  /** enviar: pede ao Litestream o envio do banco e diz se ele confirmou (replicacao.ts) */
  constructor(private posse: Posse, private enviar: () => Promise<boolean>) {}

  /** Passa a cópia desta instância a valer, depois de o banco inteiro estar nela. Até dar certo, nenhuma escrita é aceita. */
  publicar() {
    this.publicada ??= this.tentarPublicar().catch((erro: Error) => { console.error(`A cópia desta instância não foi publicada: ${erro.message}`); return false; }).then((deuCerto) => { if (!deuCerto) this.publicada = null; return deuCerto; });
    return this.publicada;
  }
  private async tentarPublicar() {
    if (this.perdida || !(await this.enviar())) return false;
    const { origem, destino, id } = this.posse;
    // confere no próprio bucket: em 15/12/2026 o Litestream confirmou envios que não fez
    if (!(await listar(`${destino}/`, false)).length) throw new Error('o Litestream confirmou o envio, mas a cópia está vazia no bucket.');
    const atual = await ler();
    if (atual?.conteudo.dona !== id) { this.perdida = true; return false; }
    const limite = new Date(Date.now() - DIAS_GUARDADOS * 86400_000).toISOString();
    // já publicada quando a troca deu certo e só a resposta dela se perdeu
    const publicada = atual.conteudo.caminho === destino;
    const anteriores = publicada ? atual.conteudo.anteriores : [...atual.conteudo.anteriores.filter((copia) => copia.ate >= limite), { caminho: origem, ate: new Date().toISOString() }];
    const geracao = publicada ? atual.geracao : await trocar(atual.geracao, { dona: id, caminho: destino, anteriores });
    if (!geracao) { this.perdida = true; return false; }
    this.posse = { ...this.posse, geracao };
    void this.limpar(anteriores, limite).catch((erro: Error) => console.error(`Limpeza das cópias antigas falhou: ${erro.message}`));
    return true;
  }
  /** Confere no bucket se esta instância ainda é a dona. validade: por quantos ms vale a conferência anterior. */
  async minha(validade = 0) {
    if (this.perdida) return false;
    if (Date.now() - this.conferidaEm < validade) return true;
    const inicio = Date.now();
    const geracao = await geracaoAtual(2);
    if (geracao !== this.posse.geracao) {
      // a própria publicação também troca a geração: só é perda se a dona for outra
      const atual = await ler();
      if (atual?.conteudo.dona !== this.posse.id) { this.perdida = true; return false; }
    }
    this.conferidaEm = inicio;
    return true;
  }
  // apaga as cópias que deixaram de valer há mais de uma semana e as de partidas que nunca chegaram a publicar
  private async limpar(anteriores: Conteudo['anteriores'], limite: string) {
    const guardadas = new Set([this.posse.destino, this.posse.origem, ...anteriores.map((copia) => copia.caminho)]);
    const limiteNome = `${PASTA}${limite.replace(/[-:]|\.\d+/g, '')}`;
    const velhas = (await listar(PASTA, true)).map((pasta) => pasta.slice(0, -1)).filter((caminho) => !guardadas.has(caminho) && caminho < limiteNome);
    for (const caminho of velhas.slice(0, 20)) {
      if (!(await this.minha())) return;
      for (const nome of await listar(`${caminho}/`, false)) await gcs(`/storage/v1/b/${balde()}/o/${encodeURIComponent(nome)}`, { method: 'DELETE' });
    }
  }
}
