(function (global) {
  'use strict';

  /* 2026 train-number table (the 2026 revision; T/K are high-speed classes and
   * D is 动集).  The old 4-digit numeric ranges stay as a fallback for pages
   * that carry no letter prefix.  Military trains (90001-91998 / 93001-94998)
   * are deliberately absent: blockedTrain() drops them before this anyway.
   *
   * RULES is ordered: first matching prefix+range wins.  A rule with an empty
   * name is a stop (the class matched but has no type); a rule with an empty
   * prefix matches any train.  The firmware table generator
   * (_offline/build_tables.js) writes this same list into the external-flash
   * table, so keep the order and ranges in sync. */
  const RULES = [
    { prefix: 'DH', lo: 1, hi: 998, name: '动车组快运列车' },
    { prefix: 'DH', lo: 1001, hi: 1998, name: '动车组快运列车' },
    { prefix: 'DH', lo: 0, hi: 0xffffffff, name: '' },

    { prefix: 'DJ', lo: 1, hi: 998, name: '动车组检测列车' },
    { prefix: 'DJ', lo: 1001, hi: 1998, name: '动车组检测列车' },
    { prefix: 'DJ', lo: 2001, hi: 9998, name: '动车组确认列车' },
    { prefix: 'DJ', lo: 0, hi: 0xffffffff, name: '' },

    { prefix: 'B', lo: 1, hi: 198, name: '特快城际班列' },
    { prefix: 'B', lo: 201, hi: 998, name: '快速多式联运班列' },
    { prefix: 'B', lo: 1001, hi: 1998, name: '快速城际班列' },
    { prefix: 'B', lo: 2001, hi: 2998, name: '快速中欧班列' },
    { prefix: 'B', lo: 3001, hi: 3998, name: '快速中亚班列' },
    { prefix: 'B', lo: 4001, hi: 5998, name: '普快多式联运班列' },
    { prefix: 'B', lo: 6001, hi: 7998, name: '普快城际班列' },
    { prefix: 'B', lo: 8001, hi: 8998, name: '普快中欧班列' },
    { prefix: 'B', lo: 9001, hi: 9998, name: '普快中亚班列' },
    { prefix: 'B', lo: 0, hi: 0xffffffff, name: '' },

    /* The 55001-55998 block is a trial-run class even under a letter prefix,
     * so it has to win over the generic X/G/T/K/D table. */
    { prefix: 'D', lo: 55001, hi: 55998, name: '动力集中动车组试运转列车' },
    { prefix: 'X', lo: 55001, hi: 55998, name: '动车组试运转列车' },
    { prefix: 'G', lo: 55001, hi: 55998, name: '动车组试运转列车' },
    { prefix: 'T', lo: 55001, hi: 55998, name: '动车组试运转列车' },
    { prefix: 'K', lo: 55001, hi: 55998, name: '动车组试运转列车' },

    { prefix: 'V', lo: 6001, hi: 6998, name: '普通旅客快车' },
    { prefix: 'V', lo: 7001, hi: 7998, name: '普通旅客慢车' },
    { prefix: 'V', lo: 0, hi: 0xffffffff, name: '快速旅客列车' },

    { prefix: 'X', lo: 0, hi: 0xffffffff, name: '高速旅客列车' },
    { prefix: 'G', lo: 0, hi: 0xffffffff, name: '高速旅客列车' },
    { prefix: 'T', lo: 0, hi: 0xffffffff, name: '高速旅客列车' },
    { prefix: 'K', lo: 0, hi: 0xffffffff, name: '高速旅客列车' },
    { prefix: 'D', lo: 0, hi: 0xffffffff, name: '动集旅客列车' },
    { prefix: 'C', lo: 0, hi: 0xffffffff, name: '城际旅客列车' },
    { prefix: 'S', lo: 0, hi: 0xffffffff, name: '市郊/域旅客列车' },
    { prefix: 'Z', lo: 0, hi: 0xffffffff, name: '快速旅客列车' },
    { prefix: 'N', lo: 0, hi: 0xffffffff, name: '快速旅客列车' },
    { prefix: 'Y', lo: 0, hi: 0xffffffff, name: '普速旅游' },
    { prefix: 'L', lo: 0, hi: 0xffffffff, name: '临时旅客列车' },

    /* Old 4-digit numeric passenger ranges, kept for prefix-less pages. */
    { prefix: '', lo: 1001, hi: 1998, name: '跨局普快' },
    { prefix: '', lo: 2001, hi: 3998, name: '管内普快' },
    { prefix: '', lo: 4001, hi: 5998, name: '普客' },
    { prefix: '', lo: 6001, hi: 6198, name: '通勤' },
    { prefix: '', lo: 6201, hi: 7598, name: '路用' },
    { prefix: '', lo: 7601, hi: 8998, name: '普慢' },

    /* 5-digit freight and 路用 numbers. */
    { prefix: '', lo: 10001, hi: 19998, name: '技术直达列车' },
    { prefix: '', lo: 20001, hi: 29998, name: '直通货物列车' },
    { prefix: '', lo: 30001, hi: 39998, name: '区段货物列车' },
    { prefix: '', lo: 40001, hi: 44998, name: '摘挂列车' },
    { prefix: '', lo: 45001, hi: 49998, name: '小运转列车' },
    { prefix: '', lo: 50001, hi: 51998, name: '客车单机' },
    { prefix: '', lo: 52001, hi: 54998, name: '货车单机' },
    { prefix: '', lo: 55001, hi: 55998, name: '其他试运转列车' },
    { prefix: '', lo: 56001, hi: 58798, name: '其他路用列车' },
    { prefix: '', lo: 58801, hi: 58998, name: '路内通勤列车' },
    { prefix: '', lo: 59001, hi: 59998, name: '救援列车' },
    { prefix: '', lo: 60001, hi: 69998, name: '自备车列车' },
    { prefix: '', lo: 70001, hi: 70998, name: '超限货物列车' },
    { prefix: '', lo: 71001, hi: 77998, name: '重载货物列车' },
    { prefix: '', lo: 78001, hi: 78998, name: '冷藏列车' },
    { prefix: '', lo: 80001, hi: 84998, name: '煤炭直达列车' },
    { prefix: '', lo: 85001, hi: 85998, name: '石油直达列车' },
    { prefix: '', lo: 86001, hi: 86998, name: '始发直达列车' },
    { prefix: '', lo: 87001, hi: 89998, name: '空车直达列车' },
    { prefix: '', lo: 95001, hi: 95998, name: '抢险救灾列车' },
    /* 001-00998 is a 路用 range; keep it last so a lettered train never lands
     * here and a bare 4-digit number still fails above. */
    { prefix: '', lo: 1, hi: 998, name: '回送非图定客车底列车' },
  ];

  function band(n, lo, hi) {
    return n >= lo && n <= hi;
  }

  function trainType(prefix, n) {
    n = Number(n) || 0;
    if (global.RailProtocol && RailProtocol.blockedTrain(n)) return '';
    const p = String(prefix || '').toUpperCase().replace(/[^A-Z]/g, '');
    const key = p.charAt(0);
    const two = p.slice(0, 2);
    for (const rule of RULES) {
      const rp = rule.prefix;
      if (rp) {
        if (rp.length === 1) {
          if (key !== rp) continue;
        } else if (two !== rp) {
          continue;
        }
      }
      if (band(n, rule.lo, rule.hi)) return rule.name;
    }
    return '';
  }

  global.RailTrainType = { trainType, RULES };
  if (typeof module !== 'undefined') module.exports = global.RailTrainType;
})(typeof window !== 'undefined' ? window : globalThis);
