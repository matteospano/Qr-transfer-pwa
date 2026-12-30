/* Global LT / fountain decoder with inactivation decoding.
 * Each packet is an XOR equation over fixed-size source blocks. The transfer ID
 * and packet ID deterministically recreate the same LT neighbourhood at both ends.
 */
(function () {
  'use strict';

  function xorBytes(target, source) {
    for (let i = 0; i < target.length; i += 1) target[i] ^= source[i];
  }

  function firstSetBit(bits) {
    for (let wordIndex = 0; wordIndex < bits.length; wordIndex += 1) {
      const word = bits[wordIndex] >>> 0;
      if (word) {
        const lowest = (word & -word) >>> 0;
        return wordIndex * 32 + 31 - Math.clz32(lowest);
      }
    }
    return -1;
  }

  function xorWords(target, source) {
    for (let i = 0; i < target.length; i += 1) target[i] ^= source[i];
  }

  function makeCdf(k) {
    if (k <= 3) return [1];
    const c = 0.03;
    const delta = 0.1;
    const r = c * Math.log(k / delta) * Math.sqrt(k);
    const m = Math.max(1, Math.min(k, Math.floor(k / r)));
    const weights = new Float64Array(k + 1);
    weights[1] = 1 / k;
    for (let d = 2; d <= k; d += 1) weights[d] = 1 / (d * (d - 1));
    for (let d = 1; d < m; d += 1) weights[d] += r / (d * k);
    weights[m] += (r * Math.log(r / delta)) / k;
    let total = 0;
    for (let d = 1; d <= k; d += 1) total += weights[d];
    const cdf = new Float64Array(k);
    let cumulative = 0;
    for (let d = 1; d <= k; d += 1) {
      cumulative += weights[d] / total;
      cdf[d - 1] = cumulative;
    }
    cdf[k - 1] = 1;
    return cdf;
  }

  function makeRandom(seed) {
    let state = seed >>> 0;
    if (!state) state = 0x6d2b79f5;
    return function () {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      state >>>= 0;
      return state / 4294967296;
    };
  }

  function hashSeed(transferId, packetId) {
    let h = 2166136261;
    for (let i = 0; i < transferId.length; i += 1) {
      h ^= transferId.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    h ^= packetId;
    h = Math.imul(h, 0x9e3779b1);
    return h >>> 0;
  }

  function packetSubset(k, packetId, transferId, cdf) {
    if (packetId < k) return [packetId]; // Systematic source packet.
    const random = makeRandom(hashSeed(transferId, packetId));
    const value = random();
    let low = 0;
    let high = cdf.length - 1;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (value <= cdf[mid]) high = mid;
      else low = mid + 1;
    }
    const degree = Math.min(k, low + 1);
    const picked = new Set();
    while (picked.size < degree) picked.add(Math.floor(random() * k));
    return [...picked];
  }

  function decode(k, blockSize, transferId, packetEntries) {
    const cdf = makeCdf(k);
    const equations = [];
    const adjacency = Array.from({ length: k }, () => []);
    const activeDegree = new Int32Array(k);

    for (const [packetId, rawBlock] of packetEntries) {
      const subset = packetSubset(k, packetId, transferId, cdf);
      const equation = {
        active: new Set(subset),
        inactive: new Set(),
        rhs: new Uint8Array(rawBlock)
      };
      const equationId = equations.length;
      equations.push(equation);
      for (const variable of subset) {
        adjacency[variable].push(equationId);
        activeDegree[variable] += 1;
      }
    }

    const expressions = new Array(k);
    const coreSet = new Set();
    const queue = [];
    let queueIndex = 0;

    for (let i = 0; i < equations.length; i += 1) {
      if (equations[i].active.size === 1) queue.push(i);
    }

    function processQueue() {
      while (queueIndex < queue.length) {
        const equationId = queue[queueIndex++];
        const equation = equations[equationId];
        if (equation.active.size !== 1) continue;
        const variable = equation.active.values().next().value;
        if (expressions[variable] || coreSet.has(variable)) continue;

        const expressionVariables = new Set(equation.inactive);
        const constant = equation.rhs.slice();
        expressions[variable] = { variables: expressionVariables, constant };

        for (const relatedId of adjacency[variable]) {
          const related = equations[relatedId];
          if (!related.active.delete(variable)) continue;
          activeDegree[variable] -= 1;
          xorBytes(related.rhs, constant);
          for (const coreVariable of expressionVariables) {
            if (related.inactive.has(coreVariable)) related.inactive.delete(coreVariable);
            else related.inactive.add(coreVariable);
          }
          if (related.active.size === 1) queue.push(relatedId);
        }
      }
    }

    processQueue();
    let solvedCount = expressions.reduce((count, item) => count + (item ? 1 : 0), 0);

    // Inactivate high-degree variables until the remaining equations peel down
    // to a compact system involving only the inactive variables.
    while (solvedCount + coreSet.size < k) {
      let selected = -1;
      let selectedDegree = 0;
      for (let variable = 0; variable < k; variable += 1) {
        if (expressions[variable] || coreSet.has(variable)) continue;
        if (activeDegree[variable] > selectedDegree) {
          selected = variable;
          selectedDegree = activeDegree[variable];
        }
      }
      if (selected < 0) {
        for (let variable = 0; variable < k; variable += 1) {
          if (!expressions[variable] && !coreSet.has(variable)) coreSet.add(variable);
        }
        break;
      }

      coreSet.add(selected);
      for (const equationId of adjacency[selected]) {
        const equation = equations[equationId];
        if (equation.active.delete(selected)) {
          activeDegree[selected] -= 1;
          equation.inactive.add(selected);
          if (equation.active.size === 1) queue.push(equationId);
        }
      }
      processQueue();
      solvedCount = expressions.reduce((count, item) => count + (item ? 1 : 0), 0);
    }

    const coreVariables = [...coreSet];
    if (coreVariables.length) {
      const coreIndex = new Map(coreVariables.map((variable, index) => [variable, index]));
      const wordCount = Math.ceil(coreVariables.length / 32);
      const basis = new Array(coreVariables.length).fill(null);
      let rank = 0;

      for (const equation of equations) {
        if (equation.active.size !== 0 || equation.inactive.size === 0) continue;
        const bits = new Uint32Array(wordCount);
        for (const variable of equation.inactive) {
          const index = coreIndex.get(variable);
          if (index === undefined) continue;
          bits[index >>> 5] |= (1 << (index & 31));
        }
        const rhs = equation.rhs.slice();
        while (true) {
          const pivot = firstSetBit(bits);
          if (pivot < 0) break;
          if (!basis[pivot]) {
            basis[pivot] = { bits, rhs };
            rank += 1;
            break;
          }
          xorWords(bits, basis[pivot].bits);
          xorBytes(rhs, basis[pivot].rhs);
        }
        if (rank === coreVariables.length) break;
      }

      if (rank < coreVariables.length) {
        return { ok: false, rank, coreSize: coreVariables.length };
      }

      const coreValues = new Array(coreVariables.length);
      for (let pivot = coreVariables.length - 1; pivot >= 0; pivot -= 1) {
        const row = basis[pivot];
        if (!row) return { ok: false, rank, coreSize: coreVariables.length };
        const value = row.rhs.slice();
        for (let variable = pivot + 1; variable < coreVariables.length; variable += 1) {
          if ((row.bits[variable >>> 5] & (1 << (variable & 31))) !== 0) xorBytes(value, coreValues[variable]);
        }
        coreValues[pivot] = value;
      }

      const coreValuesByVariable = new Map(coreVariables.map((variable, index) => [variable, coreValues[index]]));
      const sourceBlocks = new Array(k);
      for (let variable = 0; variable < k; variable += 1) {
        if (coreValuesByVariable.has(variable)) {
          sourceBlocks[variable] = coreValuesByVariable.get(variable);
          continue;
        }
        const expression = expressions[variable];
        if (!expression) return { ok: false, rank, coreSize: coreVariables.length };
        const value = expression.constant.slice();
        for (const coreVariable of expression.variables) {
          const coreValue = coreValuesByVariable.get(coreVariable);
          if (!coreValue) return { ok: false, rank, coreSize: coreVariables.length };
          xorBytes(value, coreValue);
        }
        sourceBlocks[variable] = value;
      }
      return { ok: true, sourceBlocks };
    }

    const sourceBlocks = new Array(k);
    for (let variable = 0; variable < k; variable += 1) {
      if (!expressions[variable]) return { ok: false, rank: 0, coreSize: 0 };
      sourceBlocks[variable] = expressions[variable].constant;
    }
    return { ok: true, sourceBlocks };
  }

  self.onmessage = (event) => {
    const { k, blockSize, transferId, packetEntries } = event.data || {};
    try {
      if (!Number.isInteger(k) || k < 1 || k > 100000 || !Number.isInteger(blockSize) || blockSize < 1) {
        throw new Error('Invalid fountain decoder parameters.');
      }
      const result = decode(k, blockSize, transferId, packetEntries || []);
      if (!result.ok) {
        self.postMessage({ ok: false, rank: result.rank, coreSize: result.coreSize });
        return;
      }
      const output = new Uint8Array(k * blockSize);
      for (let i = 0; i < k; i += 1) output.set(result.sourceBlocks[i], i * blockSize);
      self.postMessage({ ok: true, buffer: output.buffer }, [output.buffer]);
    } catch (error) {
      self.postMessage({ ok: false, error: error.message || 'Fountain decoding failed.' });
    }
  };
})();
