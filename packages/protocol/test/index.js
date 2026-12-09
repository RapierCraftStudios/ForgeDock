// Entry for `node --test test/` on Node >= 22, which resolves a directory
// argument as a module path instead of scanning it.
import './card.test.mjs';
import './emit.test.mjs';
import './parse.test.mjs';
import './validate.test.mjs';
