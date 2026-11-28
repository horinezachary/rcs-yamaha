// What each Yamaha console family offers over RCP, from the parameter lists the Companion module
// carries (bitfocus/companion-module-yamaha-rcp, schemas/*.txt, MIT licence). Counts are the most a
// family has; smaller models of a family answer ERROR for channels they lack, and the desk model drops
// those.

export type FamilyId = 'clql' | 'tf' | 'dm3' | 'dm7' | 'pm';
export type Kind = 'InCh' | 'StInCh' | 'FxRtnCh' | 'Mix' | 'Mtrx' | 'St' | 'Mono' | 'DCA';

export interface KindInfo {
  kind: Kind;
  count: number;
  /** Has a colour on the desk (Label/Color). */
  color: boolean;
  /** Has a fader level (Fader/Level). */
  level: boolean;
  /** Meter address for mtrstart, when the family meters this kind. */
  meter?: string;
}

export interface Family {
  id: FamilyId;
  name: string;
  kinds: KindInfo[];
  /** Mute groups (MuteMaster): 0 when the family has none over RCP. */
  muteGroups: number;
  /** Mute groups have names (MuteMaster/Label/Name). */
  muteNames: boolean;
  /**
   * How scenes are addressed. lib: one list, MIXER:Lib/Scene. banks: two banks, scene_a and scene_b,
   * with the desk answering only for the bank in use.
   */
  scenes: 'lib' | 'banks';
  /** Scene numbers are text ("12.00", point scenes): the _t_ex commands, after scpmode sstype "text". */
  textScenes: boolean;
  /** Highest scene number to look for when reading the list (0 is the initial scene on CL/QL). */
  sceneMin: number;
  sceneMax: number;
}

const k = (kind: Kind, count: number, color = true, level = true, meter?: string): KindInfo => ({ kind, count, color, level, ...(meter ? { meter } : {}) });

export const FAMILIES: Record<FamilyId, Family> = {
  clql: {
    id: 'clql',
    name: 'CL / QL',
    kinds: [
      k('InCh', 72),
      k('StInCh', 16),
      k('Mix', 24, true, true, 'MIXER:Current/Mix/PostOn'),
      k('Mtrx', 8, true, true, 'MIXER:Current/Mtrx/PostOn'),
      k('St', 3),
      k('DCA', 16)
    ],
    muteGroups: 8,
    muteNames: true,
    scenes: 'lib',
    textScenes: false,
    sceneMin: 0,
    sceneMax: 300
  },
  tf: {
    id: 'tf',
    name: 'TF',
    kinds: [
      k('InCh', 40, true, true, 'MIXER:Current/InCh/PostOn'),
      k('StInCh', 4, true, true, 'MIXER:Current/StInCh/PostOn'),
      k('FxRtnCh', 4, true, true, 'MIXER:Current/FxRtnCh/PostOn'),
      k('Mix', 20, true, true, 'MIXER:Current/Mix/PostOn'),
      k('Mtrx', 4, true, true, 'MIXER:Current/Mtrx/PostOn'),
      k('St', 2, true, true, 'MIXER:Current/St/PostOn'),
      k('Mono', 1, true, true, 'MIXER:Current/Mono/PostOn'),
      k('DCA', 8)
    ],
    muteGroups: 6,
    muteNames: true,
    scenes: 'banks',
    textScenes: false,
    sceneMin: 0,
    sceneMax: 99
  },
  dm3: {
    id: 'dm3',
    name: 'DM3',
    kinds: [
      k('InCh', 16, true, true, 'MIXER:Current/InCh/PostOn'),
      k('StInCh', 2, true, true, 'MIXER:Current/StInCh/PostOn'),
      k('FxRtnCh', 4, true, true, 'MIXER:Current/FxRtnCh/PostOn'),
      k('Mix', 6, true, true, 'MIXER:Current/Mix/PostOn'),
      k('Mtrx', 2, true, true, 'MIXER:Current/Mtrx/PostOn'),
      k('St', 2, true, true, 'MIXER:Current/St/PostOn')
    ],
    muteGroups: 0,
    muteNames: false,
    scenes: 'banks',
    textScenes: false,
    sceneMin: 0,
    sceneMax: 99
  },
  dm7: {
    id: 'dm7',
    name: 'DM7',
    kinds: [
      k('InCh', 120, true, true, 'MIXER:Current/InCh/PostOn'),
      k('Mix', 48, true, true, 'MIXER:Current/Mix/PostOn'),
      k('Mtrx', 12, true, true, 'MIXER:Current/Mtrx/PostOn'),
      k('St', 4, true, true, 'MIXER:Current/St/PostOn'),
      k('DCA', 24)
    ],
    muteGroups: 0,
    muteNames: false,
    scenes: 'banks',
    textScenes: true,
    sceneMin: 1,
    sceneMax: 500
  },
  pm: {
    id: 'pm',
    name: 'Rivage PM',
    kinds: [
      k('InCh', 288),
      k('Mix', 72, true, true, 'MIXER:Current/Mix/PostOn'),
      k('Mtrx', 36, true, true, 'MIXER:Current/Mtrx/PostOn'),
      k('St', 4),
      k('DCA', 24)
    ],
    muteGroups: 12,
    muteNames: true,
    scenes: 'lib',
    textScenes: true,
    sceneMin: 1,
    sceneMax: 500
  }
};

export const FAMILY_IDS = Object.keys(FAMILIES) as FamilyId[];

/** The family from the desk's product name (devinfo productname), or null when it isn't one we know. */
export function familyOf(product: string): FamilyId | null {
  const p = product.toUpperCase().replace(/\s+/g, '');
  if (/^(CL|QL)\d/.test(p)) return 'clql';
  if (/^TF/.test(p)) return 'tf';
  if (/^DM3/.test(p)) return 'dm3';
  if (/^DM7/.test(p)) return 'dm7';
  if (/^(PM|RIVAGE|DSP-R|CS-R|DSPR|CSR|RPIO)/.test(p)) return 'pm';
  return null;
}

/** Short names shown on strips. */
export const KIND_LABEL: Record<Kind, string> = {
  InCh: 'CH',
  StInCh: 'ST IN',
  FxRtnCh: 'FX RTN',
  Mix: 'MIX',
  Mtrx: 'MTRX',
  St: 'ST',
  Mono: 'MONO',
  DCA: 'DCA'
};

/** Where the main (stereo) master's on/off lives: St channels 0 and 1, which are L and R. */
export const MAIN_KIND: Kind = 'St';
export const MAIN_CHANNELS = [0, 1];

export function addr(kind: Kind | 'MuteMaster', what: 'on' | 'level' | 'name' | 'color'): string {
  if (kind === 'MuteMaster') return what === 'on' ? 'MIXER:Current/MuteMaster/On' : 'MIXER:Current/MuteMaster/Label/Name';
  switch (what) {
    case 'on':
      return `MIXER:Current/${kind}/Fader/On`;
    case 'level':
      return `MIXER:Current/${kind}/Fader/Level`;
    case 'name':
      return `MIXER:Current/${kind}/Label/Name`;
    case 'color':
      return `MIXER:Current/${kind}/Label/Color`;
  }
}

/** Scene commands for a family. bank is 'a' or 'b' on banked desks, ignored otherwise. */
export function sceneTarget(f: Family, bank: 'a' | 'b' | null): string {
  return f.scenes === 'banks' ? `scene_${bank ?? 'a'}` : 'MIXER:Lib/Scene';
}

export function sceneCmd(f: Family, base: 'sscurrent' | 'ssinfo' | 'ssrecall'): string {
  return `${base}${f.textScenes ? 't' : ''}_ex`;
}

/** A scene number as the desk wants it in a command. */
export function sceneArg(f: Family, num: number): string {
  return f.textScenes ? `"${num.toFixed(2)}"` : String(num);
}

/** Desk colour names to screen colours (CL/QL, TF and PM names; TF says SkyBlue and Pink). */
export const COLORS: Record<string, string> = {
  blue: '#2F6FE0',
  orange: '#F08A1C',
  yellow: '#F2C811',
  purple: '#8E4FD8',
  cyan: '#1FC2D9',
  skyblue: '#1FC2D9',
  magenta: '#E040A8',
  pink: '#E040A8',
  red: '#E0393E',
  green: '#2DB451',
  white: '#E8E8E8',
  off: ''
};

export function colorOf(name: string | null | undefined): string {
  if (!name) return '';
  return COLORS[name.toLowerCase().replace(/\s+/g, '')] ?? '';
}
