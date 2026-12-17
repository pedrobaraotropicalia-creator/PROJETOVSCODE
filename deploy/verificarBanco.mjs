// Verifica o banco restaurado do bucket antes de o app e o Litestream abrirem (deploy/iniciar.sh). Índice que não bate com a tabela
// é refeito a partir dela (REINDEX) e a partida segue; se ainda sobrar erro, sai com código 1 e a instância não sobe.
// Em 17/12/2026 um índice inconsistente na cópia (duas instâncias gravando no mesmo caminho, ver server/src/trava.ts) deixou o
// sistema fora do ar até esta verificação existir.
import fs from 'node:fs';
import Database from 'better-sqlite3';

const arquivo = process.argv[2];
if (!arquivo) throw new Error('Uso: node deploy/verificarBanco.mjs ARQUIVO');
// sem cópia no bucket não há o que verificar: o app cria o banco vazio
if (!fs.existsSync(arquivo)) process.exit(0);

const db = new Database(arquivo);
const erros = () => db.pragma('integrity_check(20)').map((linha) => linha.integrity_check).filter((texto) => texto !== 'ok');
const antes = erros();
if (antes.length) {
  console.error(`Banco restaurado com erro de integridade, refazendo os índices: ${antes.join('; ')}`);
  db.exec('REINDEX');
  const depois = erros();
  if (depois.length) throw new Error(`O banco continua com erro depois do REINDEX: ${depois.join('; ')}`);
  console.error('Índices refeitos e banco íntegro. Confira a auditoria: uma linha pode ter se perdido da tabela junto com o erro.');
}
db.close();
