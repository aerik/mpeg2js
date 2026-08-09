// Decoder orchestration: walks the elementary stream and drives the layers below.
//
// This owns sequence and picture state, the frame pool, the reference slots and the display
// reorder. The slice decoder is handed a target frame and the references it needs; it never
// chooses them. Keeping that split is what stops reference management from tangling with
// pixel code, where B-frame and field-pairing bugs become very hard to localise.

import { BitReader } from './bitreader.js';
import { BitstreamError, UnsupportedStreamError } from './errors.js';
import {
    EXTENSION_START_CODE,
    EXT_PICTURE_CODING,
    EXT_QUANT_MATRIX,
    EXT_SEQUENCE,
    EXT_SEQUENCE_DISPLAY,
    GROUP_START_CODE,
    PICTURE_START_CODE,
    PICTURE_STRUCTURE_BOTTOM_FIELD,
    PICTURE_TYPE_B,
    PICTURE_TYPE_I,
    PICTURE_TYPE_P,
    SEQUENCE_END_CODE,
    SEQUENCE_HEADER_CODE,
    SLICE_START_CODE_MAX,
    SLICE_START_CODE_MIN,
    USER_DATA_START_CODE,
} from './constants.js';
import {
    SequenceState,
    parseQuantMatrixExtension,
    parseSequenceDisplayExtension,
    parseSequenceExtension,
    parseSequenceHeader,
    validateSequence,
} from './sequence.js';
import {
    GopState,
    PictureState,
    parseGopHeader,
    parsePictureCodingExtension,
    parsePictureHeader,
} from './picture.js';
import { FramePool } from './frame.js';
import { SliceDecoder } from './slice.js';

export class Mpeg2Decoder {
    constructor(options = {}) {
        this.onFrame = options.onFrame ?? null;
        this.onSequence = options.onSequence ?? null;
        this.onError = options.onError ?? null;
        /** When false, a failed picture is reported and skipped instead of aborting. */
        this.strict = options.strict ?? false;

        this.sequence = new SequenceState();
        this.picture = new PictureState();
        this.gop = new GopState();
        this.slices = new SliceDecoder();

        this.pool = null;
        this.currentFrame = null;

        // Reference slots. `older` is the forward reference for B pictures, `newer` is the
        // most recently decoded reference and the source for P prediction.
        this.olderReference = null;
        this.newerReference = null;

        // Set when a GOP is entered without a usable past reference, so the leading B
        // pictures that would predict from nothing can be dropped instead of predicted.
        this._dropLeadingB = false;

        // Field pairing state. A frame built from two field pictures is only complete, and
        // only displayable, once the second field has been decoded into it.
        this._pendingFieldFrame = null;
        this._pendingFieldParity = -1;
        this.isSecondField = false;
        this.currentParity = 0;

        this.stats = {
            pictures: 0,
            framesEmitted: 0,
            slices: 0,
            skippedPictures: 0,
            errors: [],
        };
    }

    _ensurePool() {
        if (
            !this.pool ||
            this.pool.mbWidth !== this.sequence.mbWidth ||
            this.pool.mbHeight !== this.sequence.mbHeight
        ) {
            this._releaseReferences();
            this.pool = new FramePool(this.sequence.mbWidth, this.sequence.mbHeight);
        }
    }

    _releaseReferences() {
        if (this.pool) {
            if (this.olderReference) this.pool.release(this.olderReference);
            if (this.newerReference) this.pool.release(this.newerReference);
        }
        this.olderReference = null;
        this.newerReference = null;
    }

    /**
     * @param {Uint8Array} video elementary stream
     * @param {{limit?: number}} [options] stop after this many emitted frames
     */
    decode(video, options = {}) {
        const limit = options.limit ?? Infinity;
        const reader = new BitReader(video);

        let sequenceValidated = false;
        let pictureOpen = false;

        for (;;) {
            const code = reader.nextStartCode();
            if (code < 0) break;
            const offset = Math.max(0, reader.byteOffset - 4);

            try {
                if (code === SEQUENCE_HEADER_CODE) {
                    pictureOpen = this._finishPicture(pictureOpen);
                    parseSequenceHeader(reader, this.sequence, offset);
                } else if (code === EXTENSION_START_CODE) {
                    const id = reader.read(4);
                    if (id === EXT_SEQUENCE) {
                        parseSequenceExtension(reader, this.sequence, offset);
                        // Validate EVERY sequence extension, not only the first. A stream can
                        // start inside what this decoder handles and leave it part way
                        // through: resolutionchange.mpg switches frame size at picture 33, and
                        // nothing stops a stream switching chroma format or frame size the
                        // same way. Validating once would let a later header introduce a
                        // configuration that decodes into garbage, or a frame large enough to
                        // exhaust memory, both past the guard that exists to catch them.
                        validateSequence(this.sequence, offset);
                        const resized =
                            !this.pool ||
                            this.pool.mbWidth !== this.sequence.mbWidth ||
                            this.pool.mbHeight !== this.sequence.mbHeight;
                        sequenceValidated = true;
                        this._ensurePool();
                        if (resized && this.onSequence) this.onSequence(this.sequence);
                    } else if (id === EXT_SEQUENCE_DISPLAY) {
                        parseSequenceDisplayExtension(reader, this.sequence);
                    } else if (id === EXT_QUANT_MATRIX) {
                        parseQuantMatrixExtension(reader, this.sequence);
                    } else if (id === EXT_PICTURE_CODING) {
                        parsePictureCodingExtension(reader, this.picture, offset);
                        this._beginPicture(offset);
                        pictureOpen = true;
                    }
                } else if (code === GROUP_START_CODE) {
                    parseGopHeader(reader, this.gop);
                    // Entering a group with no reference in hand means this is where decoding
                    // began, so the group's leading B pictures belong to a group that was
                    // never decoded and must be dropped.
                    //
                    // closed_gop is deliberately NOT consulted. It says those B pictures do
                    // not predict across the group boundary, so they could be decoded from
                    // this group's I picture alone. It does not say they belong to this
                    // group: they still DISPLAY before its I picture. A caller who started
                    // decoding here asked for this group, and emitting two frames that
                    // belong before it shifts every frame that follows.
                    //
                    // Assigned, not merely set: a group entered with a reference already in
                    // hand must CLEAR a flag armed by an earlier random access entry.
                    this._dropLeadingB = this.gop.brokenLink || !this.newerReference;
                } else if (code === PICTURE_START_CODE) {
                    pictureOpen = this._finishPicture(pictureOpen);
                    if (!sequenceValidated) {
                        throw new BitstreamError('picture before sequence header', offset);
                    }
                    parsePictureHeader(reader, this.picture, offset);
                } else if (code >= SLICE_START_CODE_MIN && code <= SLICE_START_CODE_MAX) {
                    if (!pictureOpen) {
                        throw new BitstreamError('slice outside a picture', offset);
                    }
                    if (this.currentFrame) {
                        this.slices.decodeSlice(
                            reader,
                            code,
                            this.sequence,
                            this.picture,
                            this.currentFrame,
                            this._references
                        );
                        this.stats.slices++;
                    }
                } else if (code === SEQUENCE_END_CODE) {
                    pictureOpen = this._finishPicture(pictureOpen);
                }
                // User data and unrecognised extensions need nothing: the next start code
                // scan steps over their payload.
            } catch (error) {
                if (error instanceof UnsupportedStreamError) throw error;
                if (this.strict) throw error;

                this.stats.errors.push({ offset, message: error.message });
                this.stats.skippedPictures++;
                if (this.onError) this.onError(error);
                this._abandonPicture();
                pictureOpen = false;
                if (this.stats.errors.length > 256) break;
            }

            if (this.stats.framesEmitted >= limit) break;
        }

        this._finishPicture(pictureOpen);
        this.flush();
        return this.stats;
    }

    get _references() {
        // A P picture predicts forward from the most recent reference. A B picture predicts
        // forward from the older one and backward from the newer.
        const isB = this.picture.codingType === PICTURE_TYPE_B;
        return {
            forward: isB ? this.olderReference : this.newerReference,
            backward: isB ? this.newerReference : null,
            // Needed only by field pictures. The second field of a frame may predict from
            // the first field of that same frame, which is not in either reference slot
            // because the frame is still being built.
            current: this.currentFrame,
            currentParity: this.currentParity,
            isSecondField: this.isSecondField,
        };
    }

    _beginPicture(offset) {
        this._ensurePool();

        const type = this.picture.codingType;
        const isField = !this.picture.isFramePicture;
        const parity =
            this.picture.pictureStructure === PICTURE_STRUCTURE_BOTTOM_FIELD ? 1 : 0;

        // A field picture that completes the frame already in progress.
        const isSecondField =
            isField && this._pendingFieldFrame !== null && this._pendingFieldParity !== parity;

        if (type === PICTURE_TYPE_B) {
            // The leading B pictures of an open group predict forward from the picture
            // before that group, which was never decoded when the group is reached by
            // seeking. Drop them: they display ahead of this group's I picture, so a player
            // that seeked here does not want them, and predicting them from whatever the
            // recycled buffer held is worse than a missing frame.
            //
            // They come AFTER the I picture in coded order while displaying BEFORE it,
            // which is precisely why this flag cannot be cleared when the I picture
            // arrives. Clearing it there leaves every leading B picture in the stream
            // throwing on its missing reference, and each one takes its whole run of slices
            // down with it. Output order survives, because a thrown picture emits nothing
            // just as a dropped one does, so the damage is thousands of spurious errors and
            // wasted work rather than wrong pixels. That is exactly the kind of fault that
            // hides until someone watches the error callback.
            // Incomplete references identify the leading B pictures exactly: they are the
            // only B pictures reached before this group's second reference picture has been
            // decoded. Decoding forward from the start of a stream never produces one.
            if (!this.olderReference || !this.newerReference) {
                if (!this._dropLeadingB) {
                    throw new BitstreamError('B picture with incomplete references', offset);
                }
                this.currentFrame = null;
                this.stats.pictures++;
                this.stats.skippedPictures++;
                return;
            }
        }
        if (type === PICTURE_TYPE_P && !this.newerReference && !isSecondField) {
            throw new BitstreamError('P picture with no reference frame', offset);
        }

        // Field pairing. Two field pictures of complementary parity share one frame
        // buffer; only when both have been decoded is there a frame to display.
        //
        // The P-without-reference check above is deliberately relaxed for a second field.
        // The very first frame of a stream may be coded as an I field followed by a P
        // field, and 7.6.3.5 constrains that P field so it can only predict from its own
        // frame's I field. It is legal, and it is the ordinary way to open an interlaced
        // stream, so rejecting it would refuse the first frame of perfectly valid content.
        if (isField) {
            if (isSecondField) {
                // Second field of the frame already in progress.
                this.currentFrame = this._pendingFieldFrame;
                this.isSecondField = true;
            } else {
                // First field, or a lost partner. A mismatched or missing second field
                // means a field was dropped; start fresh rather than emitting a half
                // decoded frame.
                if (this._pendingFieldFrame) this.pool.release(this._pendingFieldFrame);
                this.currentFrame = this.pool.acquire();
                this.currentFrame.pictureCodingType = type;
                this.currentFrame.temporalReference = this.picture.temporalReference;
                this.isSecondField = false;
            }
            this._pendingFieldFrame = this.currentFrame;
            this._pendingFieldParity = parity;
            this.currentParity = parity;
            this.stats.pictures++;
            return;
        }

        // A frame picture arriving while a field is pending means its partner never came.
        this._discardPendingField();
        this.isSecondField = false;
        this.currentParity = 0;

        this.currentFrame = this.pool.acquire();
        this.currentFrame.pictureCodingType = type;
        this.currentFrame.temporalReference = this.picture.temporalReference;
        this.stats.pictures++;
    }

    /**
     * Complete the current picture and place it in the output order.
     *
     * Output order is derived structurally: a reference picture is held back until the next
     * reference arrives, and B pictures are emitted as soon as they are decoded. It is NOT
     * derived from temporal_reference, which is modulo 1024 and resets at every GOP header.
     *
     * @returns {boolean} always false, so callers can assign it to their open flag
     */
    _finishPicture(isOpen) {
        if (!isOpen || !this.currentFrame) {
            this.currentFrame = null;
            return false;
        }

        const frame = this.currentFrame;
        this.currentFrame = null;

        // Pad after every field, not just after a complete frame: the second field of a
        // frame may reference the first field of that same frame, so the first field's
        // borders have to be usable before the second is decoded.
        frame.padBorders();

        if (!this.picture.isFramePicture && !this.isSecondField) {
            // First field of a pair. Nothing to display yet.
            return false;
        }
        this._pendingFieldFrame = null;
        this._pendingFieldParity = -1;

        if (frame.pictureCodingType === PICTURE_TYPE_B) {
            this._emit(frame);
            return false;
        }

        // A new reference arriving means the previously most recent reference is now the
        // oldest picture not yet displayed, so it is emitted here.
        //
        // Emit `newerReference`, not `olderReference`. Coded I0 P3 B1 B2 P6 must display as
        // I0 B1 B2 P3 B4 B5 P6: when P3 is decoded, I0 is what becomes displayable, and I0
        // is sitting in `newerReference` at that moment. Emitting `olderReference` instead
        // lags by one reference and reorders the whole stream, yet produces an identical
        // sequence for I+P content where display order already equals coded order, so the
        // mistake hides completely until B pictures appear.
        //
        // Emitting does not release the frame: I0 stays in the slots because B1 and B2 have
        // not been decoded yet and still predict from it.
        if (this.newerReference) this._emit(this.newerReference);
        this.olderReference = this.newerReference;
        this.newerReference = frame;

        // Both slots are populated, so the group entered by seeking is now fully anchored
        // and any later B picture short of a reference is a real fault rather than a random
        // access artefact. This is what stops the drop flag from swallowing the ordinary B
        // pictures further into the same group.
        if (this.olderReference && this.newerReference) this._dropLeadingB = false;
        return false;
    }

    _abandonPicture() {
        if (this.currentFrame) {
            // A half-decoded first field must not stay pending: its partner would decode
            // into a frame whose other field is stale, which is worse than a dropped frame
            // because it looks decoded.
            if (this._pendingFieldFrame === this.currentFrame) {
                this._pendingFieldFrame = null;
                this._pendingFieldParity = -1;
            }
            this.pool.release(this.currentFrame);
            this.currentFrame = null;
        }
    }

    /** Drop a first field whose partner never arrived. */
    _discardPendingField() {
        if (this._pendingFieldFrame) {
            this.pool.release(this._pendingFieldFrame);
            this._pendingFieldFrame = null;
            this._pendingFieldParity = -1;
            this.stats.skippedPictures++;
        }
    }

    _emit(frame) {
        this.stats.framesEmitted++;
        if (this.onFrame) {
            this.onFrame(frame);
        } else {
            this.pool.release(frame);
        }
    }

    /**
     * Drain the reference slots at end of stream.
     *
     * Without this the last one or two frames are silently lost, which is the single most
     * common "the output is a frame short" defect.
     */
    flush() {
        // An unpaired first field at end of stream is half a frame. Emitting it would show
        // one field of new content interlaced with whatever the recycled buffer held.
        this._discardPendingField();

        // Only the most recent reference is still undisplayed: the older slot was emitted
        // when this one arrived.
        if (this.newerReference) {
            this._emit(this.newerReference);
        }
        this.olderReference = null;
        this.newerReference = null;
    }
}

/** Convenience for tests and tools: decode a stream and collect frames. */
export function decodeToFrames(video, options = {}) {
    const frames = [];
    const decoder = new Mpeg2Decoder({
        ...options,
        onFrame: (frame) => {
            frames.push(frame);
        },
    });
    const stats = decoder.decode(video, options);
    return { frames, stats, sequence: decoder.sequence, decoder };
}
