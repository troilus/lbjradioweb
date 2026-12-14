(function (global) {
  'use strict';

  /* 2026 train-number table (the 2026 revision; T/K are high-speed classes and
   * D is 动集).  The old 4-digit numeric ranges stay as a fallback for pages
   * that carry no letter prefix.  Military trains (90001-91998 / 93001-94998)
   * are deliberately absent: blockedTrain() drops them before this anyway. */
  const TYPES = {
    X: '高速旅客列车',
    G: '高速旅客列车',
    T: '高速旅客列车',
    K: '高速旅客列车',
    D: '动集旅客列车',
    C: '城际旅客列车',
    S: '市郊/域旅客列车',
    Z: '快速旅客列车',
    N: '快速旅客列车',
    Y: '普速旅游',
    L: '临时旅客列车',
  };

  function band(n, lo, hi) {
    return n >= lo && n <= hi;
  }

  function trainType(prefix, n) {
    n = Number(n) || 0;
    if (global.RailProtocol && RailProtocol.blockedTrain(n)) return '';
    /* Keep both letters: DH and DJ are two-letter classes and their ranges do
     * not overlap the single-letter table.  LBJ's "00" prefix normalises to
     * nothing, so the numeric ranges below still apply. */
    const p = String(prefix || '').toUpperCase().replace(/[^A-Z]/g, '');
    const key = p.charAt(0);

    if (p === 'DH') {
      return (band(n, 1, 998) || band(n, 1001, 1998)) ? '动车组快运列车' : '';
    }
    if (p === 'DJ') {
      if (band(n, 1, 998) || band(n, 1001, 1998)) return '动车组检测列车';
      if (band(n, 2001, 9998)) return '动车组确认列车';
      return '';
    }
    if (key === 'B') {
      if (band(n, 1, 198)) return '特快城际班列';
      if (band(n, 201, 998)) return '快速多式联运班列';
      if (band(n, 1001, 1998)) return '快速城际班列';
      if (band(n, 2001, 2998)) return '快速中欧班列';
      if (band(n, 3001, 3998)) return '快速中亚班列';
      if (band(n, 4001, 5998)) return '普快多式联运班列';
      if (band(n, 6001, 7998)) return '普快城际班列';
      if (band(n, 8001, 8998)) return '普快中欧班列';
      if (band(n, 9001, 9998)) return '普快中亚班列';
      return '';
    }
    /* The 55001-55998 block is a trial-run class even under a letter prefix,
     * so it has to win over the generic X/G/T/K/D table. */
    if (band(n, 55001, 55998)) {
      if (key === 'D') return '动力集中动车组试运转列车';
      if (key === 'X' || key === 'G' || key === 'T' || key === 'K') {
        return '动车组试运转列车';
      }
    }
    if (key === 'V') {
      if (band(n, 6001, 6998)) return '普通旅客快车';
      if (band(n, 7001, 7998)) return '普通旅客慢车';
      return '快速旅客列车';
    }
    if (TYPES[key]) return TYPES[key];

    /* Old 4-digit numeric passenger ranges, kept for prefix-less pages. */
    if (band(n, 1001, 1998)) return '跨局普快';
    if (band(n, 2001, 3998)) return '管内普快';
    if (band(n, 4001, 5998)) return '普客';
    if (band(n, 6001, 6198)) return '通勤';
    if (band(n, 6201, 7598)) return '路用';
    if (band(n, 7601, 8998)) return '普慢';

    /* 5-digit freight and 路用 numbers. */
    if (band(n, 10001, 19998)) return '技术直达列车';
    if (band(n, 20001, 29998)) return '直通货物列车';
    if (band(n, 30001, 39998)) return '区段货物列车';
    if (band(n, 40001, 44998)) return '摘挂列车';
    if (band(n, 45001, 49998)) return '小运转列车';
    if (band(n, 50001, 51998)) return '客车单机';
    if (band(n, 52001, 54998)) return '货车单机';
    if (band(n, 55001, 55998)) return '其他试运转列车';
    if (band(n, 56001, 58798)) return '其他路用列车';
    if (band(n, 58801, 58998)) return '路内通勤列车';
    if (band(n, 59001, 59998)) return '救援列车';
    if (band(n, 60001, 69998)) return '自备车列车';
    if (band(n, 70001, 70998)) return '超限货物列车';
    if (band(n, 71001, 77998)) return '重载货物列车';
    if (band(n, 78001, 78998)) return '冷藏列车';
    if (band(n, 80001, 84998)) return '煤炭直达列车';
    if (band(n, 85001, 85998)) return '石油直达列车';
    if (band(n, 86001, 86998)) return '始发直达列车';
    if (band(n, 87001, 89998)) return '空车直达列车';
    if (band(n, 95001, 95998)) return '抢险救灾列车';
    /* 001-00998 is a 路用 range; keep it last so a lettered train never lands
     * here and a bare 4-digit number still fails above. */
    if (band(n, 1, 998)) return '回送非图定客车底列车';
    return '';
  }

  global.RailTrainType = { trainType };
  if (typeof module !== 'undefined') module.exports = global.RailTrainType;
})(typeof window !== 'undefined' ? window : globalThis);
