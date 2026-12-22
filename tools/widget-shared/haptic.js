/* eslint-env browser */

'use strict';

window.PbthHaptic = function pbthHaptic(Homey) {
  try {
    if (typeof Homey.hapticFeedback === 'function') Homey.hapticFeedback();
  } catch (e) { // eslint-disable-line @typescript-eslint/no-unused-vars
    /* only allowed after a touch */
  }
};
