#!/bin/sh
# Partida do container (Dockerfile). Com LITESTREAM_BUCKET, restaura o banco do Cloud Storage e sobe o app debaixo do Litestream,
# que copia cada escrita para o bucket (deploy/litestream.yml). Sem ele, o banco fica só no disco do container.
set -e
if [ -z "$LITESTREAM_BUCKET" ]; then
  echo "LITESTREAM_BUCKET não definido: o banco $DATABASE_FILE se perde quando o container desligar."
  exec node server/dist/server.js
fi
export LITESTREAM_SOCKET=/tmp/litestream.sock
mkdir -p "$(dirname "$DATABASE_FILE")"
# assume a trava do bucket (server/src/trava.ts): diz de qual cópia restaurar e o caminho só desta instância para copiar. Tem de vir antes
# da restauração: daqui em diante a instância anterior não confirma mais nenhuma escrita
TRAVA=$(node server/dist/assumirTrava.js)
set -- $TRAVA
export TRAVA_ID="$1" TRAVA_GERACAO="$2" TRAVA_ORIGEM="$3" TRAVA_DESTINO="$4"
echo "Trava assumida: restaurando de $TRAVA_ORIGEM, copiando para $TRAVA_DESTINO."
# só a cópia de antes da trava pode estar vazia (primeira partida, em que o app cria o banco). Nas demais, cópia ausente é erro: uma falha
# derruba a partida, a trava continua apontando para a mesma cópia e o banco do bucket fica intacto
VAZIO=""
if [ "$TRAVA_ORIGEM" = caixa ]; then VAZIO=-if-replica-exists; fi
export LITESTREAM_CAMINHO="$TRAVA_ORIGEM"
litestream restore -if-db-not-exists $VAZIO "$DATABASE_FILE"
# refaz índices inconsistentes da cópia; qualquer outro dano derruba a partida, também sem mexer no bucket
node deploy/verificarBanco.mjs "$DATABASE_FILE"
export LITESTREAM_CAMINHO="$TRAVA_DESTINO"
exec litestream replicate -exec "node server/dist/server.js"
