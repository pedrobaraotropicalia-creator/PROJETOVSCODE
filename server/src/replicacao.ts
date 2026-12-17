import http from 'node:http';
import type express from 'express';
import { arquivoBanco } from './db';
import { Trava } from './trava';

// Com o Litestream rodando (deploy/iniciar.sh define LITESTREAM_SOCKET), a resposta de toda escrita só sai depois de ele confirmar
// o envio ao Cloud Storage: na cobrança por requisição o Cloud Run tira a CPU da instância entre as requisições, e o envio em segundo
// plano ficaria para a requisição seguinte ou para o desligamento. Sem o socket (desenvolvimento local), não faz nada.
const socket = process.env.LITESTREAM_SOCKET;
// segundos que a resposta espera o Litestream; depois disso ela sai mesmo assim, porque o dado já está gravado na instância e vai no próximo envio
const espera = 5;

const sincronizar = () => new Promise<boolean>((pronto) => {
  const falhou = (motivo: string) => { console.error(`Litestream não confirmou o envio ao Cloud Storage: ${motivo}`); pronto(false); };
  const pedido = http.request({ socketPath: socket, path: '/sync', method: 'POST', headers: { 'Content-Type': 'application/json' }, timeout: (espera + 2) * 1000 }, (resposta) => {
    let corpo = '';
    resposta.setEncoding('utf8').on('data', (parte) => { corpo += parte; }).on('end', () => (resposta.statusCode === 200 ? pronto(true) : falhou(`${resposta.statusCode} ${corpo}`)));
  });
  pedido.on('timeout', () => pedido.destroy(new Error('tempo esgotado'))).on('error', (erro) => falhou(erro.message));
  pedido.end(JSON.stringify({ path: arquivoBanco, wait: true, timeout: espera }));
});

// trava de instância (trava.ts), com a posse que o deploy/iniciar.sh assumiu antes de restaurar o banco
const { TRAVA_ID: id, TRAVA_GERACAO: geracao, TRAVA_ORIGEM: origem, TRAVA_DESTINO: destino } = process.env;
const trava = socket && id && geracao && origem && destino ? new Trava({ id, geracao, origem, destino }, sincronizar) : null;

// quem perdeu a trava recusa o que chegar e desliga, para o Cloud Run mandar tudo à instância dona; os 2 s deixam as respostas em curso saírem
let desligando = false;
const desligar = () => {
  if (desligando) return;
  desligando = true;
  console.log('Outra instância assumiu o banco: esta vai desligar.');
  setTimeout(() => process.exit(0), 2000);
};
// nada foi executado: o client repete sozinho quando vê este código (client/src/api.ts)
const recusar = (res: express.Response) => void res.status(503).json({ erro: 'O sistema está reiniciando. Tente de novo em alguns segundos.', codigo: 'INSTANCIA_TROCADA' });

// segura o res.end das rotas que alteram dados até o envio (as de leitura passam direto) e só deixa a instância dona da trava atender a API
export const aguardarReplicacao: express.RequestHandler = async (req, res, next) => {
  if (!socket) return next();
  const leitura = ['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (trava && req.path.startsWith('/api/') && req.path !== '/api/health') {
    try {
      // a leitura também confere (com 1 s de validade): a instância sem a trava tem um banco parado no tempo, e salvar por cima dele apagaria dados
      const pode = leitura ? await trava.minha(1000) : await trava.publicar() && await trava.minha();
      if (trava.perdida) desligar();
      if (!pode) return recusar(res);
    } catch (erro) {
      // sem falar com o bucket, a escrita não teria como ser confirmada; a leitura segue
      console.error(`Não foi possível conferir a trava: ${(erro as Error).message}`);
      if (!leitura) return recusar(res);
    }
  }
  if (leitura) return next();
  const end = res.end.bind(res) as (...args: unknown[]) => express.Response;
  res.end = ((...args: unknown[]) => {
    void sincronizar().then(async () => {
      // conferida depois do envio: se outra instância assumiu no meio, ela pode ter restaurado o banco sem esta escrita
      if (trava && !(await trava.minha().catch((erro: Error) => { console.error(`Não foi possível conferir a trava: ${erro.message}`); return true; }))) {
        desligar();
        res.end = end as typeof res.end;
        if (!res.headersSent) return res.removeHeader('ETag'), res.status(503).json({ erro: 'O sistema reiniciou enquanto salvava. Atualize a página e confira se a alteração foi gravada antes de repetir.' });
      }
      return end(...args);
    });
    return res;
  }) as typeof res.end;
  next();
};
// adianta a publicação para a primeira escrita não esperar por ela
if (trava) void trava.publicar();
