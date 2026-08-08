// Typed errors.
//
// Callers need to tell three situations apart, because the right response differs:
//
//   UnsupportedStreamError - the stream is valid but outside what this decoder handles
//                            (4:2:2, High Level, MPEG-1). Report it to the user; retrying
//                            or resyncing will not help.
//   BitstreamError         - the stream is malformed or we lost sync. Often recoverable by
//                            resyncing at the next sequence header.
//   InternalError          - a decoder invariant broke. Always a bug here, never the data.
//
// Every error carries a byte offset where known, because "it failed" is not actionable and
// "it failed at 0x1A34F" can be dumped and inspected.

export class Mpeg2Error extends Error {
    constructor(message, offset) {
        super(offset === undefined ? message : `${message} (at byte offset ${offset})`);
        this.name = new.target.name;
        this.offset = offset;
    }
}

/** The stream is valid MPEG-2 but uses tools this decoder does not implement. */
export class UnsupportedStreamError extends Mpeg2Error {
    constructor(message, offset, detail) {
        super(message, offset);
        this.detail = detail;
    }
}

/** The stream is malformed, truncated, or we lost synchronisation. */
export class BitstreamError extends Mpeg2Error {}

/** A decoder invariant was violated. This is always a bug in this library. */
export class InternalError extends Mpeg2Error {}
