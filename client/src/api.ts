const API = import.meta.env.VITE_API_URL || '/api';

export const money = (value: number) => value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

// esperas entre as tentativas enquanto o Cloud Run troca a instância que atende (uma partida leva de 2 a 5 s)
const esperasDaTroca = [1000, 2000, 3000, 4000, 5000];

export async function request(path: string, options: RequestInit = {}, tentativa = 0): Promise<any> {
  const token = localStorage.getItem('token');
  // sem conexão o fetch rejeita com a mensagem do navegador, em inglês ("Failed to fetch")
  const response = await fetch(`${API}${path}`, { ...options, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(options.headers || {}) } }).catch(() => { throw new Error('Sem conexão com o servidor. Verifique a internet e tente de novo.'); });
  // o corpo vazio (204) vale {}; já um corpo que não chega inteiro (a conexão caiu no meio, comum no celular) é erro,
  // mesmo com status 200: devolver {} faria a tela receber um objeto no lugar da lista e quebrar inteira
  const corpo = await response.text().catch(() => null);
  let data;
  try { data = corpo ? JSON.parse(corpo) : {}; } catch { data = null; }
  // INSTANCIA_TROCADA: o servidor recusou antes de executar (server/src/replicacao.ts), então repetir é seguro até para salvar.
  // O 503 do próprio Cloud Run, sem JSON, sai quando a instância desliga: aí só a leitura se repete, porque a escrita pode ter entrado
  const leitura = (options.method ?? 'GET').toUpperCase() === 'GET';
  if (response.status === 503 && (data?.codigo === 'INSTANCIA_TROCADA' || (leitura && data === null)) && tentativa < esperasDaTroca.length) {
    await new Promise((pronto) => setTimeout(pronto, esperasDaTroca[tentativa]));
    return request(path, options, tentativa + 1);
  }
  if (!response.ok) throw Object.assign(new Error(data?.erro || 'Não foi possível concluir a operação.'), { status: response.status });
  if (corpo === null || data === null) throw new Error('A resposta do servidor chegou incompleta. Verifique a internet e tente de novo.');
  return data;
}
