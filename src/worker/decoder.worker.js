// Worker entry point. Deliberately almost empty.
//
// Everything worth testing lives in session.js, which knows nothing about Workers and runs
// under plain Node. What remains here is the message plumbing, which cannot be tested without
// a real Worker and so is kept small enough to read in one go.
//
// Loaded as a module worker: new Worker(url, { type: 'module' }).

import { DecoderSession } from './session.js';

const session = new DecoderSession((message, transfer) => {
    self.postMessage(message, transfer ?? []);
});

self.onmessage = (event) => {
    session.handle(event.data);
};
