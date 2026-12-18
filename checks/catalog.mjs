// Fixed CLI fixtures for offline tests. Never read the installed model caches here.
import {parseAgy,parseCodex} from '../planner/catalog.mjs';
export const catalog={
  antigravity:parseAgy([
    'Fetching available models...',
    'gemini-4-neon-low\tGemini 4 Neon (Low)',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-helium-high\tGemini Helium (High)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
    'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)'
  ].join('\n')),
  codex:parseCodex({models:['gpt-6.3-astra','gpt-6.2-astra','gpt-6.2-sol','gpt-6-luna','gpt-6.1-terra','gpt-reserve'].map(slug=>({
    slug,visibility:slug==='gpt-reserve'?'hide':'list',supported_reasoning_levels:[{effort:'high'},{effort:'medium'}]}))}),
  deepseek:{model:'deepseek-flash',effort:'high'}
};
