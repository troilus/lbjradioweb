(function (global) {
  'use strict';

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

  function trainType(prefix, n) {
    n = Number(n) || 0;
    if (global.RailProtocol && RailProtocol.blockedTrain(n)) return '';
    const key = String(prefix || '').trim().toUpperCase().charAt(0);
    if (key === 'V') {
      if (n >= 6001 && n <= 6998) return '普通旅客快车';
      if (n >= 7001 && n <= 7998) return '普通旅客慢车';
      return '快速旅客列车';
    }
    if (TYPES[key]) return TYPES[key];
    if (n >= 1001 && n <= 1998) return '跨局普快';
    if (n >= 2001 && n <= 3998) return '管内普快';
    if (n >= 4001 && n <= 5998) return '普客';
    if (n >= 6001 && n <= 6198) return '通勤';
    if (n >= 6201 && n <= 7598) return '路用';
    if (n >= 7601 && n <= 8998) return '普慢';
    return '';
  }

  global.RailTrainType = { trainType };
  if (typeof module !== 'undefined') module.exports = global.RailTrainType;
})(typeof window !== 'undefined' ? window : globalThis);
