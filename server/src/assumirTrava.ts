// Chamado por deploy/iniciar.sh antes de restaurar o banco: assume a trava e imprime "id geração origem destino" para o script
import { assumir } from './trava';

assumir().then(({ id, geracao, origem, destino }) => console.log(id, geracao, origem, destino)).catch((erro) => { console.error(erro); process.exit(1); });
