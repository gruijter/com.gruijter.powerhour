// Copy of tools/widget-shared/haptic.js - edit there, run gen.js.
/* eslint-env browser */

'use strict';

window.PbthHaptic = function pbthHaptic(Homey) {
  try {
    if (typeof Homey.hapticFeedback === 'function') Homey.hapticFeedback();
  } catch (e) { // eslint-disable-line @typescript-eslint/no-unused-vars
    /* only allowed after a touch */
  }
};
