'use strict';
// Advanced feature: comment sentiment analysis.
// Uses Azure AI Language (REST) when AZURE_LANGUAGE_ENDPOINT/KEY are set, otherwise a local lexicon fallback
// so the app (and tests) work offline.
const POS = ['love', 'great', 'amazing', 'awesome', 'good', 'nice', 'cool', 'fun', 'funny', 'best', 'beautiful', 'wow', 'brilliant', 'happy', 'perfect', 'fantastic'];
const NEG = ['hate', 'bad', 'awful', 'terrible', 'boring', 'worst', 'ugly', 'sad', 'stupid', 'trash', 'horrible', 'annoying', 'cringe', 'poor'];

function localSentiment(text) {
  const words = text.toLowerCase().match(/[a-z']+/g) || [];
  let score = 0;
  for (const w of words) { if (POS.includes(w)) score++; if (NEG.includes(w)) score--; }
  const label = score > 0 ? 'positive' : score < 0 ? 'negative' : 'neutral';
  return { label, score, source: 'local' };
}

async function azureSentiment(text, endpoint, key) {
  const url = `${endpoint.replace(/\/$/, '')}/language/:analyze-text?api-version=2023-04-01`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Ocp-Apim-Subscription-Key': key },
    body: JSON.stringify({
      kind: 'SentimentAnalysis',
      analysisInput: { documents: [{ id: '1', language: 'en', text }] },
    }),
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`Language API ${res.status}`);
  const doc = (await res.json()).results.documents[0];
  return { label: doc.sentiment, score: doc.confidenceScores.positive - doc.confidenceScores.negative, source: 'azure' };
}

async function analyse(text, cfg) {
  if (cfg.languageEndpoint && cfg.languageKey) {
    try { return await azureSentiment(text, cfg.languageEndpoint, cfg.languageKey); }
    catch (e) { console.warn('Azure sentiment failed, using fallback:', e.message); }
  }
  return localSentiment(text);
}

module.exports = { analyse, localSentiment };
