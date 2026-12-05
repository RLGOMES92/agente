// Entrada serverless da Vercel: exporta o app Express de server.js.
// Sem este arquivo a Vercel não tinha nenhuma função para executar e o
// deploy da branch de migração não gerava saída válida (último deploy
// estava CANCELED). O vercel.json reescreve todas as rotas para cá.
import app from '../server.js';

export default app;
