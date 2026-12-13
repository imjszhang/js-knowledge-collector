// Exact package layouts checked by this skill. Capabilities still come from the SDK.
const layouts = Object.freeze({
  '0.14.0-alpha.1': [14],
  '0.14.0-alpha.2': [14],
  '0.14.0-alpha.3': [14],
  '0.14.0-alpha.4': [14],
  '0.15.0-alpha.0': [14, 15],
  '0.15.0-alpha.1': [14, 15],
  '0.15.0-alpha.2': [14, 15],
  '0.15.0-alpha.3': [14, 15],
  '0.15.0-alpha.4': [14, 15],
  '0.15.0-alpha.5': [14, 15],
  '0.15.0-alpha.6': [14, 15],
  '0.15.0-alpha.7': [14, 15],
  '0.15.0-alpha.10': [14, 15],
  '0.15.0-alpha.11': [14, 15],
  '0.15.0-alpha.12': [14, 15],
  '0.15.0-alpha.13': [14, 15],
  '0.15.0-alpha.14': [14, 15],
  '0.15.0-alpha.15': [14, 15],
  '0.15.0-alpha.16': [14, 15],
  '0.15.0-alpha.17': [14, 15],
  '0.15.0-alpha.18': [14, 15],
  '0.15.0-alpha.19': [14, 15],
  '0.15.0-alpha.20': [14, 15],
  '0.15.0-alpha.21': [14, 15],
  '0.15.0-alpha.22': [14, 15],
  '0.15.0-alpha.23': [14, 15],
  '0.16.0-alpha.0': [14, 15, 16],
  '0.17.0-alpha.0': [14, 15, 16, 17],
  '0.18.0-alpha.0': [14, 15, 16, 17, 18],
  '0.18.0-alpha.1': [14, 15, 16, 17, 18],
  '0.18.0-alpha.2': [14, 15, 16, 17, 18],
  '0.18.0-alpha.3': [14, 15, 16, 17, 18],
  '0.18.0-alpha.4': [14, 15, 16, 17, 18],
  '0.18.0-alpha.5': [14, 15, 16, 17, 18],
  '0.18.0-alpha.6': [14, 15, 16, 17, 18],
  '0.18.0-alpha.7': [14, 15, 16, 17, 18],
});
export const supportedRuntimeVersions = Object.freeze(Object.keys(layouts));

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;
const SCHEMAS_018 = Object.freeze([14, 15, 16, 17, 18]);

function parseSemver(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_RE.exec(value);
  if (!match) return null;
  let prerelease = [];
  if (match[4] !== undefined) {
    prerelease = match[4].split('.');
    if (prerelease.some(part => !part.length)) return null;
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease,
  };
}

function compareSemver(a, b) {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) throw Error('Invalid semver comparison input');
  for (const field of ['major', 'minor', 'patch']) {
    if (left[field] !== right[field]) return left[field] < right[field] ? -1 : 1;
  }
  const lp = left.prerelease;
  const rp = right.prerelease;
  if (!lp.length && !rp.length) return 0;
  if (!lp.length) return 1;
  if (!rp.length) return -1;
  const len = Math.max(lp.length, rp.length);
  for (let i = 0; i < len; i += 1) {
    if (lp[i] === undefined) return -1;
    if (rp[i] === undefined) return 1;
    const li = lp[i];
    const ri = rp[i];
    if (li === ri) continue;
    const lNum = /^\d+$/.test(li);
    const rNum = /^\d+$/.test(ri);
    if (lNum && rNum) {
      const ln = Number(li);
      const rn = Number(ri);
      if (ln !== rn) return ln < rn ? -1 : 1;
      continue;
    }
    if (lNum !== rNum) return lNum ? -1 : 1;
    return li < ri ? -1 : 1;
  }
  return 0;
}

function isSupported018Runtime(version) {
  const parsed = parseSemver(version);
  if (!parsed || parsed.major !== 0 || parsed.minor !== 18) return false;
  return compareSemver(version, '0.18.0-alpha.0') >= 0;
}

export function isSupportedRuntimeVersion(version) {
  return Object.hasOwn(layouts, version) || isSupported018Runtime(version);
}

// Classify an observation supplied by an existing runtime or an isolated test.
// This helper deliberately neither imports a runtime nor infers capability from a version.
export function hostFactsCompatibility(capabilities) {
  if (capabilities === undefined) return { status: 'not-observed', supported: null, requiredVersion: 1 };
  if (capabilities === null) return { status: 'unavailable', supported: false, requiredVersion: 1 };
  const version = typeof capabilities === 'object' && !Array.isArray(capabilities) ? capabilities.version : undefined;
  return { status: version === 1 ? 'supported' : 'unsupported', supported: version === 1,
    requiredVersion: 1, observedVersion: Number.isSafeInteger(version) ? version : null };
}

export function runtimeCompatibility(version) {
  const schemas = Object.hasOwn(layouts, version) ? layouts[version] : isSupported018Runtime(version) ? SCHEMAS_018 : undefined;
  return { knowledge: schemas ? { supported: true, schemas: [...schemas] } : { supported: false, schemas: [] },
    materials: schemas?.includes(15) ? 'check-public-capabilities' : 'not-supported-by-this-adapter' };
}
export function assertKnowledgeSchema(version, schema) {
  const compatibility = runtimeCompatibility(version);
  if (!compatibility.knowledge.schemas.includes(schema)) throw Error(`Knowledge sync does not support js-superagent ${version} with state schema ${schema}; inspect and upgrade separately`);
}
