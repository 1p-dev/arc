import type { Rule } from './types.js';

export const RULES: Rule[] = [
  // Structure
  { code: 'S1', severity: 'error', pass: 1, description: 'Flow header' },
  { code: 'S2', severity: 'error', pass: 1, description: 'Description' },
  { code: 'S3', severity: 'error', pass: 1, description: 'Trigger section' },
  { code: 'S4', severity: 'error', pass: 1, description: 'Steps section' },
  { code: 'S5', severity: 'error', pass: 1, description: 'On Flow Error section' },
  { code: 'S6', severity: 'error', pass: 1, description: 'Sequential numbering' },
  { code: 'S7', severity: 'error', pass: 1, description: 'Step names' },
  { code: 'S8', severity: 'warning', pass: 1, description: 'Filename matches' },

  // Error coverage
  { code: 'E1', severity: 'error', pass: 1, description: 'Error coverage' },
  { code: 'E2', severity: 'error', pass: 1, description: 'WAIT/TIMEOUT pairing' },
  { code: 'E3', severity: 'error', pass: 1, description: 'RETRY max count' },
  { code: 'E4', severity: 'error', pass: 1, description: 'RETRY exhaustion fallback' },
  { code: 'E5', severity: 'error', pass: 2, description: 'No silent failures' },

  // Logic
  { code: 'L1', severity: 'error', pass: 1, description: 'IF has actions' },
  { code: 'L2', severity: 'warning', pass: 2, description: 'Decision completeness' },
  { code: 'L3', severity: 'error', pass: 1, description: 'GOTO targets exist' },
  { code: 'L4', severity: 'error', pass: 1, description: 'No unreachable steps' },
  { code: 'L5', severity: 'error', pass: 2, description: 'No infinite loops' },
  { code: 'L6', severity: 'error', pass: 2, description: 'Every branch terminates' },
  { code: 'L7', severity: 'error', pass: 2, description: 'Flow terminates' },

  // Reference
  { code: 'R1', severity: 'error', pass: 1, description: 'Flow references valid' },
  { code: 'R2', severity: 'warning', pass: 1, description: 'Skill references valid' },
  { code: 'R3', severity: 'warning', pass: 1, description: 'All inputs used' },
  { code: 'R4', severity: 'error', pass: 1, description: 'No circular flow references' },

  // Style
  { code: 'Y1', severity: 'warning', pass: 1, description: 'Keywords UPPERCASE' },
  { code: 'Y2', severity: 'warning', pass: 2, description: 'Normal sentence case' },
  { code: 'Y3', severity: 'warning', pass: 1, description: 'Steps under 15 lines' },
];

export const RULE_MAP: Record<string, Rule> = Object.fromEntries(
  RULES.map(r => [r.code, r]),
);
