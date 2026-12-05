import type { TransitionKind } from './model.js';

export interface TransitionSpec {
  kind: TransitionKind;
  name: string;
  en: string;
  badge: string;
  tone: string;
}

const specs: TransitionSpec[] = [
  { kind: 'cut', name: '硬切', en: 'Hard Cut', badge: '切', tone: 'neutral' },
  { kind: 'dissolve', name: '叠化', en: 'Cross Dissolve', badge: '叠', tone: 'cool' },
  { kind: 'fade_black', name: '黑场淡入淡出', en: 'Dip to Black', badge: '黑', tone: 'dark' },
  { kind: 'fade_white', name: '闪白', en: 'Dip to White', badge: '白', tone: 'light' },
  { kind: 'wipe', name: '划像', en: 'Wipe', badge: '划', tone: 'warm' },
  { kind: 'whip_pan', name: '甩镜', en: 'Whip Pan', badge: '甩', tone: 'warm' },
  { kind: 'match_cut', name: '匹配剪辑', en: 'Match Cut', badge: '匹', tone: 'accent' },
  { kind: 'jump_cut', name: '跳切', en: 'Jump Cut', badge: '跳', tone: 'warm' },
  { kind: 'j_cut', name: 'J-Cut', en: 'Audio Leads', badge: 'J', tone: 'audio' },
  { kind: 'l_cut', name: 'L-Cut', en: 'Audio Trails', badge: 'L', tone: 'audio' },
];

const byKind = new Map(specs.map((spec) => [spec.kind, spec]));

export function transitionSpec(kind: TransitionKind | undefined | null): TransitionSpec {
  return byKind.get(kind ?? 'cut') ?? specs[0]!;
}
