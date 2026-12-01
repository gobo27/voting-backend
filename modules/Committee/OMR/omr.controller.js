"use strict";
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const sharp = require("sharp");
const { Worker } = require("node:worker_threads");
const { analyzeBubbles } = require("./omr_opencv");
const fs = require("fs/promises");
const { performance } = require("perf_hooks");
const pool = require("../../../config/db");

const DPI = 300;

const PAPER_DIMENSIONS = Object.freeze({
    A5: {
        width: Math.round(148.5 * DPI / 25.4),
        height: Math.round(210 * DPI / 25.4)
    },
    A4: {
        width: Math.round(210 * DPI / 25.4),
        height: Math.round(297 * DPI / 25.4)
    }
});

const mm = value => value * DPI / 25.4;

function validId(value) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number > 0;
}


function parseQR(qrData) {
    const parts = String(qrData || "")
        .trim()
        .split("|");

    const uuidPattern =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    const version = parts[0];
    const multi = version === "CV2";

    if (
        !["CV1", "CV2"].includes(version) ||
        parts.length !== (multi ? 5 : 4) ||
        !validId(parts[1]) ||
        !uuidPattern.test(parts[2]) ||
        !validId(parts[3]) ||
        (multi && !uuidPattern.test(parts[4]))
    ) {
        throw new Error(
            "Invalid CampusVote ballot QR code."
        );
    }

    return {
        version,
        election_id: Number(parts[1]),
        ballot_id: parts[2].toLowerCase(),
        template_id: Number(parts[3]),
        page_id: multi
            ? parts[4].toLowerCase()
            : null
    };
}

async function assertBallotScopeAccess(
    db,
    user,
    ballot,
    lock = false
) {
    function deny(message) {
        const error = new Error(message);

        error.httpStatus = 403;
        error.scopeDenied = true;

        throw error;
    }

    if (!user || !validId(user.id)) {
        deny("Invalid scanner account.");
    }

    // Super Admin can scan all departments.
    if (user.role === "super_admin") {
        return;
    }

    if (user.role !== "committee") {
        deny("You are not authorized to scan ballots.");
    }

    const electionId = Number(ballot.election_id);
    const scopeId = Number(ballot.scope_id);

    // Preserve compatibility with existing SSC ballots.
    // This exception applies only to the old batch 23.
    if (ballot.scope_id === null) {
        if (
            electionId === 11 &&
            Number(ballot.batch_id) === 23
        ) {
            return;
        }

        deny(
            "This ballot has no assigned department or grade."
        );
    }

    if (!validId(scopeId)) {
        deny("Invalid ballot department or grade.");
    }

    const [assignments] = await db.execute(
        `SELECT
            a.assignment_id,
            s.scope_name

         FROM committee_scope_assignments a

         INNER JOIN election_scopes s
            ON s.scope_id = a.scope_id

         WHERE a.committee_user_id = ?
           AND a.scope_id = ?
           AND s.election_id = ?
           AND a.is_active = 1
           AND a.revoked_at IS NULL
           AND s.is_active = 1

         LIMIT 1
         ${lock ? "FOR UPDATE" : ""}`,

        [
            Number(user.id),
            scopeId,
            electionId
        ]
    );

    if (!assignments.length) {
        deny(
            "Unauthorized ballot. This department " +
            "or grade is not assigned to your account. " +
            "No votes saved."
        );
    }
}

/* CONSERVATIVE PAPER CROP */

function histogramPercentile(histogram, count, fraction) {
    const target = Math.ceil(count * fraction);
    let sum = 0;

    for (let value = 0; value < 256; value++) {
        sum += histogram[value];
        if (sum >= target) return value;
    }

    return 255;
}

function findPaperCrop(data, width, height) {
    const histogram = new Uint32Array(256);

    for (const value of data) {
        histogram[value]++;
    }

    const low = histogramPercentile(
        histogram, data.length, 0.10
    );

    const high = histogramPercentile(
        histogram, data.length, 0.90
    );

    if (high - low < 40) {
        return { reason: "low_background_contrast" };
    }

    // A low split retains shadowed paper edges.
    const threshold = low + (high - low) * 0.24;

    const seen = new Uint8Array(width * height);
    const queue = new Int32Array(width * height);
    const components = [];

    for (let start = 0; start < data.length; start++) {
        if (seen[start] || data[start] < threshold) {
            continue;
        }

        let head = 0;
        let tail = 1;

        queue[0] = start;
        seen[start] = 1;

        let left = width;
        let right = -1;
        let top = height;
        let bottom = -1;

        while (head < tail) {
            const index = queue[head++];
            const y = Math.floor(index / width);
            const x = index - y * width;

            left = Math.min(left, x);
            right = Math.max(right, x);
            top = Math.min(top, y);
            bottom = Math.max(bottom, y);

            for (let dy = -1; dy <= 1; dy++) {
                const yy = y + dy;
                if (yy < 0 || yy >= height) continue;

                for (let dx = -1; dx <= 1; dx++) {
                    const xx = x + dx;

                    if (
                        (!dx && !dy) ||
                        xx < 0 ||
                        xx >= width
                    ) {
                        continue;
                    }

                    const next = yy * width + xx;

                    if (
                        !seen[next] &&
                        data[next] >= threshold
                    ) {
                        seen[next] = 1;
                        queue[tail++] = next;
                    }
                }
            }
        }

        if (tail >= data.length * 0.04) {
            components.push({
                area: tail,
                left,
                right,
                top,
                bottom
            });
        }
    }

    components.sort((a, b) => b.area - a.area);

    if (!components.length) {
        return { reason: "no_dominant_paper" };
    }

    const main = components[0];

    if (
        components.slice(1).some(
            component => component.area >= main.area * 0.20
        )
    ) {
        return { reason: "multiple_light_regions" };
    }

    const boxWidth = main.right - main.left + 1;
    const boxHeight = main.bottom - main.top + 1;
    const fill = main.area / (boxWidth * boxHeight);

    if (
        main.area < data.length * 0.16 ||
        fill < 0.50 ||
        boxWidth < width * 0.20 ||
        boxHeight < height * 0.20
    ) {
        return { reason: "uncertain_paper_boundary" };
    }

    const padding = Math.max(
        8,
        Math.ceil(Math.min(boxWidth, boxHeight) * 0.05)
    );

    const left = Math.max(0, main.left - padding);
    const top = Math.max(0, main.top - padding);

    const right = Math.min(
        width,
        main.right + 1 + padding
    );

    const bottom = Math.min(
        height,
        main.bottom + 1 + padding
    );

    if (
        (right - left) * (bottom - top) >
        width * height * 0.94
    ) {
        return { reason: "paper_already_fills_frame" };
    }

    return {
        crop: {
            left,
            top,
            width: right - left,
            height: bottom - top
        },
        reason: "single_dominant_light_region"
    };
}

function extractGray(image, crop) {
    const data = Buffer.allocUnsafe(
        crop.width * crop.height
    );

    for (let row = 0; row < crop.height; row++) {
        const start =
            (crop.top + row) * image.width + crop.left;

        image.data.copy(
            data,
            row * crop.width,
            start,
            start + crop.width
        );
    }

    return {
        data,
        width: crop.width,
        height: crop.height,
        channels: 1
    };
}

async function resizeGray(image, maxSide) {
    const ratio = Math.min(
        1,
        maxSide / Math.max(image.width, image.height)
    );

    const width = Math.max(
        1,
        Math.round(image.width * ratio)
    );

    const height = Math.max(
        1,
        Math.round(image.height * ratio)
    );

    if (
        width === image.width &&
        height === image.height
    ) {
        return {
            data: image.data,
            width,
            height,
            channels: 1
        };
    }

    const { data, info } = await sharp(
        image.data,
        {
            raw: {
                width: image.width,
                height: image.height,
                channels: 1
            }
        }
    )
        .resize(width, height, { fit: "fill" })
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

    return {
        data,
        width: info.width,
        height: info.height,
        channels: 1
    };
}

async function prepareBallotImage(imagePath, options = {}) {
    const started = performance.now();
    const maxSide = options.maxSide ?? 2600;
    const detectionMaxSide = options.detectionMaxSide ?? 1100;

    if (
        ![maxSide, detectionMaxSide].every(
            number =>
                Number.isSafeInteger(number) &&
                number >= 200
        )
    ) {
        throw new Error(
            "Invalid ballot preprocessing resolution."
        );
    }

    const metadata = await sharp(imagePath).metadata();

    const swap =
        metadata.orientation >= 5 &&
        metadata.orientation <= 8;

    const sourceWidth =
        metadata.autoOrient?.width ||
        (swap ? metadata.height : metadata.width);

    const sourceHeight =
        metadata.autoOrient?.height ||
        (swap ? metadata.width : metadata.height);

    if (!sourceWidth || !sourceHeight) {
        throw new Error(
            "Invalid ballot image dimensions."
        );
    }

    // Decode once. Marker and bubble processing share this coordinate frame.
    const decoded = await sharp(imagePath)
        .rotate()
        .flatten({ background: "#ffffff" })
        .resize({
            width: maxSide,
            height: maxSide,
            fit: "inside",
            withoutEnlargement: true
        })
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

    let image = {
        data: decoded.data,
        width: decoded.info.width,
        height: decoded.info.height,
        channels: 1
    };

    const uncroppedWidth = image.width;
    const uncroppedHeight = image.height;

    const analysis = await resizeGray(
        image,
        Math.min(700, detectionMaxSide)
    );

    const paper = options.autoCrop === false
        ? { reason: "disabled" }
        : findPaperCrop(
            analysis.data,
            analysis.width,
            analysis.height
        );

    let crop = {
        left: 0,
        top: 0,
        width: image.width,
        height: image.height
    };

    if (paper.crop) {
        const scaleX = image.width / analysis.width;
        const scaleY = image.height / analysis.height;

        const left = Math.max(
            0,
            Math.floor(paper.crop.left * scaleX)
        );

        const top = Math.max(
            0,
            Math.floor(paper.crop.top * scaleY)
        );

        const right = Math.min(
            image.width,
            Math.ceil(
                (paper.crop.left + paper.crop.width) * scaleX
            )
        );

        const bottom = Math.min(
            image.height,
            Math.ceil(
                (paper.crop.top + paper.crop.height) * scaleY
            )
        );

        crop = {
            left,
            top,
            width: right - left,
            height: bottom - top
        };

        image = extractGray(image, crop);
    }

    const sourceScaleX = sourceWidth / uncroppedWidth;
    const sourceScaleY = sourceHeight / uncroppedHeight;

    return {
        image,
        preprocessing: {
            source_width: sourceWidth,
            source_height: sourceHeight,
            uncropped_width: uncroppedWidth,
            uncropped_height: uncroppedHeight,
            working_width: image.width,
            working_height: image.height,
            auto_crop_applied: Boolean(paper.crop),
            auto_crop_reason: paper.reason,
            crop,
            source_crop: {
                left: crop.left * sourceScaleX,
                top: crop.top * sourceScaleY,
                width: crop.width * sourceScaleX,
                height: crop.height * sourceScaleY
            },
            auto_lighting_applied: true,
            lighting_scope: "dynamic_markers_and_opencv_bubbles",
            preprocess_ms: Math.round(
                performance.now() - started
            )
        }
    };
}

/* ORIENTATION FROM QR */

function rotatePoint(point, width, height, degrees) {
    if (degrees === 90) {
        return {
            x: height - 1 - point.y,
            y: point.x
        };
    }

    if (degrees === 180) {
        return {
            x: width - 1 - point.x,
            y: height - 1 - point.y
        };
    }

    if (degrees === 270) {
        return {
            x: point.y,
            y: width - 1 - point.x
        };
    }

    return { x: point.x, y: point.y };
}

function rotateGray(image, degrees) {
    if (!degrees) return image;

    const width = degrees === 180
        ? image.width
        : image.height;

    const height = degrees === 180
        ? image.height
        : image.width;

    const data = Buffer.allocUnsafe(width * height);

    for (let y = 0; y < image.height; y++) {
        for (let x = 0; x < image.width; x++) {
            const point = rotatePoint(
                { x, y },
                image.width,
                image.height,
                degrees
            );

            data[point.y * width + point.x] =
                image.data[y * image.width + x];
        }
    }

    return {
        ...image,
        data,
        width,
        height,
        channels: 1
    };
}

function orientPreparedBallot(prepared, location) {
    const left = location?.topLeftCorner;
    const right = location?.topRightCorner;

    if (
        !left ||
        !right ||
        ![left.x, left.y, right.x, right.y].every(Number.isFinite)
    ) {
        throw new Error(
            "QR orientation could not be established. Retake one clear ballot photo."
        );
    }

    const angle =
        Math.atan2(
            right.y - left.y,
            right.x - left.x
        ) * 180 / Math.PI;

    const degrees =
        ((-Math.round(angle / 90) * 90) % 360 + 360) % 360;

    const oldWidth = prepared.image.width;
    const oldHeight = prepared.image.height;

    const image = rotateGray(
        prepared.image,
        degrees
    );

    const qrLocation = {};

    for (const [key, point] of Object.entries(location)) {
        qrLocation[key] =
            point &&
                Number.isFinite(point.x) &&
                Number.isFinite(point.y)
                ? rotatePoint(
                    point,
                    oldWidth,
                    oldHeight,
                    degrees
                )
                : point;
    }

    return {
        ...prepared,
        image,
        qrLocation,
        preprocessing: {
            ...prepared.preprocessing,
            orientation_rotation_degrees: degrees,
            working_width: image.width,
            working_height: image.height
        }
    };
}

/* QR DECODING IN A BOUNDED WORKER */

function qrWorkerTask() {
    const {
        parentPort,
        workerData
    } = require("node:worker_threads");

    const { performance } = require("node:perf_hooks");

    const qrError = (
        code,
        message,
        httpStatus = 422
    ) => Object.assign(
        new Error(message),
        { code, httpStatus }
    );

    try {
        const jsQR = require(workerData.modulePath);
        const { image, deadline } = workerData;

        const started = performance.now();
        let attempts = 0;

        const regions = [
            {
                name: "upper-right",
                x: 0.46, y: 0, w: 0.54, h: 0.50,
                side: 1100
            },
            {
                name: "lower-left",
                x: 0, y: 0.50, w: 0.54, h: 0.50,
                side: 1100
            },
            {
                name: "upper-half",
                x: 0, y: 0, w: 1, h: 0.55,
                side: 1400
            },
            {
                name: "full",
                x: 0, y: 0, w: 1, h: 1,
                side: 1800
            }
        ];

        function regionPixels(region, enhanced) {
            const left = Math.floor(
                region.x * image.width
            );

            const top = Math.floor(
                region.y * image.height
            );

            const sourceWidth = Math.min(
                image.width - left,
                Math.round(region.w * image.width)
            );

            const sourceHeight = Math.min(
                image.height - top,
                Math.round(region.h * image.height)
            );

            const scale = Math.min(
                1,
                region.side / Math.max(
                    sourceWidth,
                    sourceHeight
                )
            );

            const width = Math.max(
                1,
                Math.round(sourceWidth * scale)
            );

            const height = Math.max(
                1,
                Math.round(sourceHeight * scale)
            );

            const rgba = new Uint8ClampedArray(
                width * height * 4
            );

            const histogram = enhanced
                ? new Uint32Array(256)
                : null;

            for (let y = 0; y < height; y++) {
                const sourceY = Math.min(
                    image.height - 1,
                    top + Math.floor(
                        (y + 0.5) * sourceHeight / height
                    )
                );

                for (let x = 0; x < width; x++) {
                    const sourceX = Math.min(
                        image.width - 1,
                        left + Math.floor(
                            (x + 0.5) * sourceWidth / width
                        )
                    );

                    const inputIndex =
                        (sourceY * image.width + sourceX) *
                        image.channels;

                    const value = image.channels === 1
                        ? image.data[inputIndex]
                        : Math.round(
                            image.data[inputIndex] * 0.299 +
                            image.data[inputIndex + 1] * 0.587 +
                            image.data[inputIndex + 2] * 0.114
                        );

                    const outputIndex =
                        (y * width + x) * 4;

                    rgba[outputIndex] = value;
                    rgba[outputIndex + 1] = value;
                    rgba[outputIndex + 2] = value;
                    rgba[outputIndex + 3] = 255;

                    if (histogram) {
                        histogram[value]++;
                    }
                }
            }

            if (histogram) {
                const count = width * height;

                let cumulative = 0;
                let low = 0;
                let high = 255;
                let foundLow = false;

                for (let value = 0; value < 256; value++) {
                    cumulative += histogram[value];

                    if (
                        !foundLow &&
                        cumulative >= count * 0.02
                    ) {
                        low = value;
                        foundLow = true;
                    }

                    if (cumulative >= count * 0.98) {
                        high = value;
                        break;
                    }
                }

                if (high > low + 8) {
                    const gain = 255 / (high - low);

                    for (
                        let index = 0;
                        index < rgba.length;
                        index += 4
                    ) {
                        const value = Math.max(
                            0,
                            Math.min(
                                255,
                                Math.round(
                                    (rgba[index] - low) * gain
                                )
                            )
                        );

                        rgba[index] = value;
                        rgba[index + 1] = value;
                        rgba[index + 2] = value;
                    }
                }
            }

            return {
                rgba,
                width,
                height,
                left,
                top,
                sourceWidth,
                sourceHeight
            };
        }

        let found = null;

        for (const enhanced of [false, true]) {
            for (const region of regions) {
                if (Date.now() >= deadline) {
                    throw qrError(
                        "OMR_QR_TIMEOUT",
                        "QR scan timed out. Retake a clear photo of one A5 ballot."
                    );
                }

                const crop = regionPixels(
                    region,
                    enhanced
                );

                const result = jsQR(
                    crop.rgba,
                    crop.width,
                    crop.height,
                    {
                        inversionAttempts: enhanced
                            ? "attemptBoth"
                            : "dontInvert"
                    }
                );

                attempts++;

                if (!result?.data) continue;

                const location = {};

                for (
                    const [key, point] of
                    Object.entries(result.location || {})
                ) {
                    if (
                        point &&
                        Number.isFinite(point.x) &&
                        Number.isFinite(point.y)
                    ) {
                        location[key] = {
                            x:
                                crop.left +
                                (point.x + 0.5) *
                                crop.sourceWidth / crop.width -
                                0.5,

                            y:
                                crop.top +
                                (point.y + 0.5) *
                                crop.sourceHeight / crop.height -
                                0.5
                        };
                    }
                }

                found = {
                    data: result.data,
                    location,
                    region: region.name,
                    enhanced,
                    attempts,
                    workerMs: Math.round(
                        performance.now() - started
                    ),
                    imageWidth: image.width,
                    imageHeight: image.height
                };

                break;
            }

            if (found) break;
        }

        if (!found) {
            throw qrError(
                "OMR_QR_NOT_FOUND",
                "QR code not detected. Retake a clear photo of one A5 ballot. No votes recorded."
            );
        }

        parentPort.postMessage({ result: found });
    } catch (error) {
        parentPort.postMessage({
            error: {
                code: error.code || "OMR_QR_WORKER_FAILED",
                message: error.message || "QR decoding failed.",
                httpStatus: error.httpStatus || 503
            }
        });
    } finally {
        parentPort.close();
    }
}

let activeQRWorkers = 0;

async function readImageQR(image, options = {}) {
    if (activeQRWorkers >= 2) {
        throw Object.assign(
            new Error(
                "The scanner is busy. Retry this ballot."
            ),
            { httpStatus: 503 }
        );
    }

    activeQRWorkers++;

    try {
        return await new Promise((resolve, reject) => {
            const started = performance.now();

            const timeoutMs = Math.max(
                1,
                Math.min(
                    10000,
                    Number(options.timeoutMs) || 6000
                )
            );

            const deadline = Date.now() + timeoutMs;

            let worker;
            let settled = false;

            const finish = (error, result) => {
                if (settled) return;
                settled = true;

                clearTimeout(timer);

                if (worker) {
                    worker.terminate();
                }

                if (error) reject(error);
                else resolve(result);
            };

            const timer = setTimeout(() => {
                finish(
                    Object.assign(
                        new Error(
                            "QR scanning timed out. Retake a clearer photo."
                        ),
                        { httpStatus: 422 }
                    )
                );
            }, timeoutMs);

            try {
                const copy = Uint8Array.from(image.data);

                worker = new Worker(
                    `(${qrWorkerTask.toString()})();`,
                    {
                        eval: true,
                        workerData: {
                            task: "omr-qr",
                            deadline,
                            modulePath: require.resolve("jsqr"),
                            image: {
                                data: copy,
                                width: image.width,
                                height: image.height,
                                channels: 1
                            }
                        },
                        transferList: [copy.buffer]
                    }
                );

                worker.once("message", message => {
                    if (Date.now() >= deadline) {
                        finish(
                            Object.assign(
                                new Error(
                                    "QR scanning timed out. Retake a clearer photo."
                                ),
                                { httpStatus: 422 }
                            )
                        );
                    } else if (message.error) {
                        finish(
                            Object.assign(
                                new Error(message.error.message),
                                {
                                    httpStatus:
                                        message.error.httpStatus || 422
                                }
                            )
                        );
                    } else {
                        finish(null, {
                            ...message.result,
                            elapsedMs: Math.round(
                                performance.now() - started
                            )
                        });
                    }
                });

                worker.once("error", () => {
                    finish(
                        Object.assign(
                            new Error(
                                "QR decoder unavailable. Check backend dependencies."
                            ),
                            { httpStatus: 503 }
                        )
                    );
                });

                worker.once("exit", () => {
                    if (!settled) {
                        finish(
                            Object.assign(
                                new Error(
                                    "QR decoder stopped before completion."
                                ),
                                { httpStatus: 503 }
                            )
                        );
                    }
                });
            } catch (_) {
                finish(
                    Object.assign(
                        new Error(
                            "QR decoder unavailable. Install jsqr in the backend."
                        ),
                        { httpStatus: 503 }
                    )
                );
            }
        });
    } finally {
        activeQRWorkers--;
    }
}

/*
 * ALIGNMENT CHANGE:
 * Slightly increased tolerances, shared by marker selection
 * and the final homography-frame validation.
 */
const ALIGNMENT_LIMITS = Object.freeze({
    ratioError: 0.24,
    widthError: 0.40,
    heightError: 0.40,
    sizeError: 0.55,
    markerAspectMin: 2 / 3,
    markerAspectMax: 1.50
});

/* DYNAMIC MARKER THRESHOLD */

function markerOtsuThreshold(histogram, total) {
    let totalSum = 0;

    for (let value = 0; value < 256; value++) {
        totalSum += value * histogram[value];
    }

    let lowerCount = 0;
    let lowerSum = 0;
    let bestScore = -1;
    let threshold = 0;

    for (let value = 0; value < 255; value++) {
        lowerCount += histogram[value];
        lowerSum += value * histogram[value];

        const upperCount = total - lowerCount;

        if (!lowerCount || !upperCount) continue;

        const lowerMean = lowerSum / lowerCount;
        const upperMean =
            (totalSum - lowerSum) / upperCount;

        const difference = lowerMean - upperMean;

        const score =
            lowerCount *
            upperCount *
            difference *
            difference;

        if (score > bestScore) {
            bestScore = score;
            threshold = value;
        }
    }

    return {
        threshold,
        separable: bestScore >= 0
    };
}

/*
 * SHADOW CHANGE:
 * Estimate local bright paper in tiles, normalize illumination,
 * then derive the marker threshold from the normalized histogram.
 *
 * No fixed original-pixel threshold is used.
 */
function markerLightingMask(data, width, height) {
    const cell = Math.max(
        24,
        Math.min(
            64,
            Math.round(Math.max(width, height) * 0.035)
        )
    );

    const columns = Math.ceil(width / cell);
    const rows = Math.ceil(height / cell);

    const paper = new Uint8Array(columns * rows);
    const histogram = new Uint32Array(256);

    for (let ty = 0; ty < rows; ty++) {
        for (let tx = 0; tx < columns; tx++) {
            histogram.fill(0);

            const x0 = tx * cell;
            const y0 = ty * cell;
            const x1 = Math.min(width, x0 + cell);
            const y1 = Math.min(height, y0 + cell);

            for (let y = y0; y < y1; y++) {
                const offset = y * width;

                for (let x = x0; x < x1; x++) {
                    histogram[data[offset + x]]++;
                }
            }

            const target = Math.ceil(
                (x1 - x0) * (y1 - y0) * 0.85
            );

            let count = 0;
            let value = 0;

            for (; value < 255; value++) {
                count += histogram[value];
                if (count >= target) break;
            }

            paper[ty * columns + tx] = value;
        }
    }

    const normalized = new Uint8Array(data.length);

    histogram.fill(0);

    for (let y = 0; y < height; y++) {
        const gy = y / cell - 0.5;

        const y0 = Math.max(
            0,
            Math.min(rows - 1, Math.floor(gy))
        );

        const y1 = Math.max(
            0,
            Math.min(rows - 1, Math.floor(gy) + 1)
        );

        for (let x = 0; x < width; x++) {
            const gx = x / cell - 0.5;

            const x0 = Math.max(
                0,
                Math.min(columns - 1, Math.floor(gx))
            );

            const x1 = Math.max(
                0,
                Math.min(columns - 1, Math.floor(gx) + 1)
            );

            /*
             * Use the lower local paper reference so a bright tile
             * is not blended across a hard shadow edge.
             */
            const baseline = Math.max(
                12,
                Math.min(
                    paper[y0 * columns + x0],
                    paper[y0 * columns + x1],
                    paper[y1 * columns + x0],
                    paper[y1 * columns + x1]
                )
            );

            const index = y * width + x;

            const value = Math.min(
                255,
                Math.round(data[index] * 255 / baseline)
            );

            normalized[index] = value;
            histogram[value]++;
        }
    }

    const otsu = markerOtsuThreshold(
        histogram,
        normalized.length
    );

    const mask = new Uint8Array(data.length);

    if (otsu.separable) {
        for (let i = 0; i < mask.length; i++) {
            mask[i] =
                normalized[i] <= otsu.threshold ? 1 : 0;
        }
    }

    return {
        mask,
        threshold: otsu.threshold,
        model: "local_bright_paper_otsu",
        background_cell_px: cell
    };
}

async function findMarkers(image, paperSize = "A5") {
    const input = image && (
        image.data || image.graydata
    );

    if (
        !image ||
        !input ||
        !Number.isInteger(image.width) ||
        !Number.isInteger(image.height) ||
        image.width < 32 ||
        image.height < 32 ||
        input.length !== image.width * image.height
    ) {
        throw markerAlignmentError(
            "Invalid grayscale image for marker detection.",
            {}
        );
    }

    const scale = Math.min(
        1,
        1100 / Math.max(image.width, image.height)
    );

    const width = Math.max(
        1,
        Math.round(image.width * scale)
    );

    const height = Math.max(
        1,
        Math.round(image.height * scale)
    );

    const decoded = await sharp(input, {
        raw: {
            width: image.width,
            height: image.height,
            channels: 1
        }
    })
        .resize(width, height, { fit: "fill" })
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });

    if (
        decoded.info.channels !== 1 ||
        decoded.data.length !== width * height
    ) {
        throw markerAlignmentError(
            "Marker preprocessing must produce one grayscale channel.",
            {}
        );
    }

    const dynamic = markerLightingMask(
        decoded.data,
        width,
        height
    );

    return detectMarkerSquares(
        {
            data: decoded.data,
            width,
            height,
            mask: dynamic.mask,
            threshold: dynamic.threshold,
            thresholdModel: dynamic.model,
            backgroundCell: dynamic.background_cell_px
        },
        image,
        { paperSize }
    );
}

/* REGISTRATION SQUARE SHAPE AND GEOMETRY */


const MARKER_LAYOUTS = {
    A5: {
        left: 8,
        right: 137,
        top: 6,
        bottom: 199
    },

    A4: {
        left: 8,
        right: 199,
        top: 6,
        bottom: 287
    }
};

const MARKER_MAX_CANDIDATES = 12;

function markerAlignmentError(message, diagnostics) {
    const error = new Error(message);

    error.code = "OMR_ALIGNMENT";
    error.httpStatus = 422;
    error.diagnostics = diagnostics;

    return error;
}

/*
 * ALIGNMENT CHANGE:
 * Fit oriented boxes so tilted solid squares retain their density.
 */
function markerSquareFit(pixels, width) {
    let best = null;

    for (
        let degrees = 0;
        degrees < 90;
        degrees += 3
    ) {
        const angle = degrees * Math.PI / 180;

        const c = Math.cos(angle);
        const s = Math.sin(angle);

        let minU = Infinity;
        let maxU = -Infinity;
        let minV = Infinity;
        let maxV = -Infinity;

        for (let i = 0; i < pixels.length; i++) {
            const y = Math.floor(pixels[i] / width);
            const x = pixels[i] - y * width;

            const u = x * c + y * s;
            const v = -x * s + y * c;

            if (u < minU) minU = u;
            if (u > maxU) maxU = u;
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
        }

        const support =
            Math.abs(c) + Math.abs(s);

        const boxWidth =
            maxU - minU + support;

        const boxHeight =
            maxV - minV + support;

        const boxArea = boxWidth * boxHeight;

        if (!best || boxArea < best.area) {
            best = {
                width: boxWidth,
                height: boxHeight,
                area: boxArea,
                degrees,
                minU: minU - support / 2,
                minV: minV - support / 2
            };
        }
    }

    return best;
}

function markerCornerCoverage(pixels, width, box) {
    const angle = box.degrees * Math.PI / 180;

    const c = Math.cos(angle);
    const s = Math.sin(angle);

    const counts = [0, 0, 0, 0];

    for (const n of pixels) {
        const y = Math.floor(n / width);
        const x = n - y * width;

        const u =
            (x * c + y * s - box.minU) / box.width;

        const v =
            (-x * s + y * c - box.minV) / box.height;

        if (u < 0.25 && v < 0.25) counts[0]++;
        if (u > 0.75 && v < 0.25) counts[1]++;
        if (u < 0.25 && v > 0.75) counts[2]++;
        if (u > 0.75 && v > 0.75) counts[3]++;
    }

    return (
        counts.reduce((sum, value) => sum + value, 0) *
        4 / pixels.length
    );
}

function markerConvex(tl, tr, bl, br) {
    const polygon = [tl, tr, br, bl];

    for (let i = 0; i < 4; i++) {
        const a = polygon[i];
        const b = polygon[(i + 1) % 4];
        const c = polygon[(i + 2) % 4];

        const cross =
            (b.x - a.x) * (c.y - b.y) -
            (b.y - a.y) * (c.x - b.x);

        if (cross <= 0) return false;
    }

    return true;
}

function markerQrPolygon(location, scaleX, scaleY) {
    if (!location) return null;

    const points = [
        location.topLeftCorner,
        location.topRightCorner,
        location.bottomRightCorner,
        location.bottomLeftCorner
    ];

    if (
        points.some(point =>
            !point ||
            !Number.isFinite(point.x) ||
            !Number.isFinite(point.y)
        )
    ) {
        return null;
    }

    return points.map(point => ({
        x: point.x * scaleX,
        y: point.y * scaleY
    }));
}

function markerInsidePolygon(x, y, polygon) {
    let sign = 0;

    for (let i = 0; i < polygon.length; i++) {
        const a = polygon[i];
        const b = polygon[(i + 1) % polygon.length];

        const cross =
            (b.x - a.x) * (y - a.y) -
            (b.y - a.y) * (x - a.x);

        if (cross === 0) continue;

        const currentSign = Math.sign(cross);

        if (sign && sign !== currentSign) {
            return false;
        }

        sign = currentSign;
    }

    return true;
}

function detectMarkerSquares(
    detectionImage,
    workingImage,
    options = {}
) {

    const markerLayout =
        MARKER_LAYOUTS[options.paperSize || "A5"];

    if (!markerLayout) {
        throw new Error("Unsupported marker layout.");
    }

    const markerWidth =
        markerLayout.right - markerLayout.left;

    const markerHeight =
        markerLayout.bottom - markerLayout.top;

    const expectedMarkerRatio =
        markerWidth / markerHeight;

    const started = performance.now();

    const {
        data,
        width: w,
        height: h
    } = detectionImage || {};

    if (
        !Number.isInteger(w) ||
        !Number.isInteger(h) ||
        w < 32 ||
        h < 32 ||
        !data ||
        data.length !== w * h ||
        !workingImage ||
        !Number.isInteger(workingImage.width) ||
        workingImage.width < 1 ||
        !Number.isInteger(workingImage.height) ||
        workingImage.height < 1
    ) {
        throw markerAlignmentError(
            "Invalid grayscale image for registration marker detection.",
            {}
        );
    }

    const scaleX = w / workingImage.width;
    const scaleY = h / workingImage.height;

    const qr = markerQrPolygon(
        options.qrLocation,
        scaleX,
        scaleY
    );

    const mask = detectionImage.mask;
    const seen = new Uint8Array(w * h);
    const queue = new Int32Array(w * h);

    const threshold = detectionImage.threshold;

    const maxX = Math.max(
        1,
        Math.round(w * 0.40)
    );

    const maxY = Math.max(
        1,
        Math.round(h * 0.40)
    );

    const corners = [
        { x: 0, y: 0 },
        { x: w - 1, y: 0 },
        { x: 0, y: h - 1 },
        { x: w - 1, y: h - 1 }
    ];

    const candidates = [];
    const componentCounts = [];

    for (
        let cornerIndex = 0;
        cornerIndex < 4;
        cornerIndex++
    ) {
        const x0 = cornerIndex % 2 === 0
            ? 0
            : w - maxX;

        const x1 = cornerIndex % 2 === 0
            ? maxX
            : w;

        const y0 = cornerIndex < 2
            ? 0
            : h - maxY;

        const y1 = cornerIndex < 2
            ? maxY
            : h;

        const cheapCandidates = [];
        let componentCount = 0;

        for (let yy = y0; yy < y1; yy++) {
            for (let xx = x0; xx < x1; xx++) {
                const start = yy * w + xx;

                if (!mask[start] || seen[start]) continue;

                componentCount++;

                let head = 0;
                let tail = 1;

                queue[0] = start;
                seen[start] = 1;

                let sx = 0;
                let sy = 0;
                let sxx = 0;
                let syy = 0;
                let sxy = 0;

                let left = xx;
                let right = xx;
                let top = yy;
                let bottom = yy;

                let touchesBoundary = false;

                while (head < tail) {
                    const n = queue[head++];

                    const py = Math.floor(n / w);
                    const px = n - py * w;

                    sx += px;
                    sy += py;
                    sxx += px * px;
                    syy += py * py;
                    sxy += px * py;

                    if (px < left) left = px;
                    if (px > right) right = px;
                    if (py < top) top = py;
                    if (py > bottom) bottom = py;

                    if (
                        px === x0 ||
                        px === x1 - 1 ||
                        py === y0 ||
                        py === y1 - 1
                    ) {
                        touchesBoundary = true;
                    }

                    let q;

                    if (px > x0) {
                        q = n - 1;

                        if (mask[q] && !seen[q]) {
                            seen[q] = 1;
                            queue[tail++] = q;
                        }
                    }

                    if (px + 1 < x1) {
                        q = n + 1;

                        if (mask[q] && !seen[q]) {
                            seen[q] = 1;
                            queue[tail++] = q;
                        }
                    }

                    if (py > y0) {
                        q = n - w;

                        if (mask[q] && !seen[q]) {
                            seen[q] = 1;
                            queue[tail++] = q;
                        }
                    }

                    if (py + 1 < y1) {
                        q = n + w;

                        if (mask[q] && !seen[q]) {
                            seen[q] = 1;
                            queue[tail++] = q;
                        }
                    }
                }

                const area = tail;

                const bw = right - left + 1;
                const bh = bottom - top + 1;

                const span = Math.max(bw, bh);

                if (
                    touchesBoundary ||
                    area < 12 ||
                    span < 4 ||
                    span > Math.min(w, h) * 0.078 ||
                    bw / bh < 0.50 ||
                    bw / bh > 2 ||
                    area / (bw * bh) < 0.43
                ) {
                    continue;
                }

                const x = sx / area;
                const y = sy / area;

                if (
                    qr &&
                    markerInsidePolygon(x, y, qr)
                ) {
                    continue;
                }

                const vx =
                    sxx / area - x * x + 1 / 12;

                const vy =
                    syy / area - y * y + 1 / 12;

                const covariance =
                    sxy / area - x * y;

                const det =
                    vx * vy - covariance * covariance;

                if (det <= 0) continue;

                const momentFill =
                    area / (12 * Math.sqrt(det));

                if (
                    momentFill < 0.76 ||
                    momentFill > 1.20
                ) {
                    continue;
                }

                cheapCandidates.push({
                    x,
                    y,
                    area,
                    distance: Math.hypot(
                        x - corners[cornerIndex].x,
                        y - corners[cornerIndex].y
                    ),
                    pixels: Int32Array.from(
                        queue.subarray(0, tail)
                    )
                });
            }
        }

        cheapCandidates.sort(
            (a, b) => a.distance - b.distance
        );

        const list = [];

        for (
            const candidate of
            cheapCandidates.slice(0, 48)
        ) {
            const box = markerSquareFit(
                candidate.pixels,
                w
            );

            const ratio = box.width / box.height;
            const density = candidate.area / box.area;
            const side = (box.width + box.height) / 2;

            if (
                side < 4 ||
                side > Math.min(w, h) * 0.055 ||
                ratio < ALIGNMENT_LIMITS.markerAspectMin ||
                ratio > ALIGNMENT_LIMITS.markerAspectMax ||
                density < 0.78 ||
                markerCornerCoverage(
                    candidate.pixels,
                    w,
                    box
                ) < 0.55
            ) {
                continue;
            }

            list.push({
                x: candidate.x,
                y: candidate.y,
                side,
                density,
                distance: candidate.distance,
                rotation: box.degrees
            });

            if (
                list.length === MARKER_MAX_CANDIDATES
            ) {
                break;
            }
        }

        candidates.push(list);
        componentCounts.push(componentCount);
    }

    const diagnostics = {
        detection_width: w,
        detection_height: h,
        threshold,
        threshold_model: detectionImage.thresholdModel,
        background_cell_px: detectionImage.backgroundCell,
        candidate_counts: candidates.map(list => list.length),
        component_counts: componentCounts,
        geometry_candidates_checked: 0
    };

    if (candidates.some(list => !list.length)) {
        throw markerAlignmentError(
            "Four registration squares were not detected. Keep one complete A5 ballot and all four black squares visible.",
            diagnostics
        );
    }

    let best = null;

    for (const tl of candidates[0]) {
        for (const tr of candidates[1]) {
            const top = Math.hypot(
                tr.x - tl.x,
                tr.y - tl.y
            );

            if (top < w * 0.40) continue;

            for (const bl of candidates[2]) {
                const left = Math.hypot(
                    bl.x - tl.x,
                    bl.y - tl.y
                );

                if (left < h * 0.40) continue;

                for (const br of candidates[3]) {
                    diagnostics.geometry_candidates_checked++;

                    const bottom = Math.hypot(
                        br.x - bl.x,
                        br.y - bl.y
                    );

                    const right = Math.hypot(
                        br.x - tr.x,
                        br.y - tr.y
                    );

                    if (
                        bottom < w * 0.40 ||
                        right < h * 0.40 ||
                        !markerConvex(tl, tr, bl, br)
                    ) {
                        continue;
                    }

                    const measuredRatio =
                        ((top + bottom) / 2) /
                        ((left + right) / 2);

                    const ratioError = Math.abs(
                        measuredRatio - expectedMarkerRatio
                    );

                    const widthError =
                        Math.abs(top - bottom) /
                        Math.max(top, bottom);

                    const heightError =
                        Math.abs(left - right) /
                        Math.max(left, right);

                    const sizes = [
                        tl.side,
                        tr.side,
                        bl.side,
                        br.side
                    ];

                    const sizeError =
                        (
                            Math.max(...sizes) -
                            Math.min(...sizes)
                        ) / Math.max(...sizes);

                    if (
                        ratioError > ALIGNMENT_LIMITS.ratioError ||
                        widthError > ALIGNMENT_LIMITS.widthError ||
                        heightError > ALIGNMENT_LIMITS.heightError ||
                        sizeError > ALIGNMENT_LIMITS.sizeError
                    ) {
                        continue;
                    }

                    // Physical 3 mm squares with 129 x 193 mm center spacing.
                    const expectedSide = 3 * Math.sqrt(
                        ((top + bottom) / (2 * markerWidth)) *
                        ((left + right) / (2 * markerHeight))
                    );

                    if (
                        sizes.some(side =>
                            side < expectedSide * 0.50 ||
                            side > expectedSide * 1.85
                        )
                    ) {
                        continue;
                    }

                    const sizeRatioError =
                        sizes.reduce(
                            (sum, side) =>
                                sum + Math.abs(
                                    Math.log(side / expectedSide)
                                ),
                            0
                        ) / 4;

                    const score =
                        ratioError * 5 +
                        widthError * 2 +
                        heightError * 2 +
                        sizeError * 1.5 +
                        sizeRatioError +
                        (
                            tl.distance +
                            tr.distance +
                            bl.distance +
                            br.distance
                        ) / (w + h);

                    if (!best || score < best.score) {
                        best = {
                            score,
                            marks: [tl, tr, bl, br]
                        };
                    }
                }
            }
        }
    }

    if (!best) {
        throw markerAlignmentError(
            "Registration squares do not match one A5 portrait ballot. Move closer, keep the page flat, and keep all four squares unobstructed.",
            diagnostics
        );
    }

    const marks = best.marks.map(mark => ({
        x: mark.x / scaleX,
        y: mark.y / scaleY
    }));

    diagnostics.elapsed_ms = Math.round(
        performance.now() - started
    );

    diagnostics.score = Number(
        best.score.toFixed(4)
    );

    Object.defineProperty(
        marks,
        "diagnostics",
        {
            value: diagnostics,
            enumerable: false
        }
    );

    return marks;
}

/* TEMPLATE DATABASE LOOKUP */


async function getTemplateCoordinates(
    db,
    templateId,
    electionId,
    pageNumber = 1,
    lock = false
) {
    const [templates] = await db.execute(
        `SELECT template_id, election_id,
                paper_size, total_pages
         FROM ballot_templates
         WHERE template_id = ?
           AND election_id = ?
         LIMIT 1 ${lock ? "FOR UPDATE" : ""}`,
        [templateId, electionId]
    );

    if (!templates.length) return null;

    const [coordinates] = await db.execute(
        `SELECT
            g.coord_id,
            g.candidate_id,
            g.bubble_code,
            g.page_number,
            g.x_pos,
            g.y_pos,
            g.width,
            g.height,
            c.name AS candidate_name,
            c.position_id,
            p.title AS position_name,
            p.max_selection
         FROM omr_grid_coordinates g
         JOIN candidates c
           ON c.candidate_id = g.candidate_id
         JOIN positions p
           ON p.position_id = c.position_id
         WHERE g.template_id = ?
           AND g.page_number = ?
           AND c.election_id = ?
           AND p.election_id = ?
         ORDER BY
            p.position_id,
            g.y_pos,
            g.x_pos
         ${lock ? "FOR UPDATE" : ""}`,
        [
            templateId,
            pageNumber,
            electionId,
            electionId
        ]
    );

    return {
        template: templates[0],
        coordinates
    };
}


/* HOMOGRAPHY */

function solve8(A, b) {
    for (let i = 0; i < 8; i++) {
        let pivot = i;

        for (let j = i + 1; j < 8; j++) {
            if (
                Math.abs(A[j][i]) >
                Math.abs(A[pivot][i])
            ) {
                pivot = j;
            }
        }

        [A[i], A[pivot]] = [A[pivot], A[i]];
        [b[i], b[pivot]] = [b[pivot], b[i]];

        if (Math.abs(A[i][i]) < 1e-10) {
            throw new Error(
                "Invalid marker geometry."
            );
        }

        const divisor = A[i][i];

        for (let k = i; k < 8; k++) {
            A[i][k] /= divisor;
        }

        b[i] /= divisor;

        for (let j = 0; j < 8; j++) {
            if (j === i) continue;

            const factor = A[j][i];

            for (let k = i; k < 8; k++) {
                A[j][k] -= factor * A[i][k];
            }

            b[j] -= factor * b[i];
        }
    }

    return b;
}

function homography(from, to) {
    const A = [];
    const b = [];

    for (let i = 0; i < 4; i++) {
        const { x, y } = from[i];
        const { x: u, y: v } = to[i];

        A.push([
            x, y, 1,
            0, 0, 0,
            -u * x,
            -u * y
        ]);

        b.push(u);

        A.push([
            0, 0, 0,
            x, y, 1,
            -v * x,
            -v * y
        ]);

        b.push(v);
    }

    return solve8(A, b);
}

function project(H, x, y) {
    const d = H[6] * x + H[7] * y + 1;

    if (Math.abs(d) < 1e-10) return null;

    return {
        x: (
            H[0] * x +
            H[1] * y +
            H[2]
        ) / d,

        y: (
            H[3] * x +
            H[4] * y +
            H[5]
        ) / d
    };
}

/* POSITION VALIDATION */

function validatePositionVotes(grouped) {
    const positions = [...grouped.values()].map(position => {
        const markedCandidates = position.candidates.filter(
            candidate => candidate.filled
        );

        const marked = markedCandidates.length;

        const overvoted =
            marked > position.max_selection;

        const unclear = position.candidates.some(
            candidate => candidate.unclear
        );

        let result = "BLANK";

        // Unclear shading also takes priority in an overvoted position.
        if (unclear) {
            result = "NEEDS_REVIEW";
        } else if (overvoted) {
            result = "SKIPPED_OVERVOTE";
        } else if (marked > 0) {
            result = "COUNTED";
        }

        return {
            ...position,
            marked,
            overvoted,
            unclear,
            result,
            recorded: result === "COUNTED" ? marked : 0
        };
    });

    const votes = positions.flatMap(position =>
        position.result === "COUNTED"
            ? position.candidates
                .filter(candidate => candidate.filled)
                .map(candidate => ({
                    candidate_id: candidate.candidate_id,
                    position_id: position.position_id,
                    fill_intensity: candidate.fill_intensity
                }))
            : []
    );

    return { positions, votes };
}

function multiPageCountingEnabled() {
    return process.env.OMR_MULTIPAGE_QR_TEST === "true" &&
        process.env.OMR_MULTIPAGE_COUNT_TEST === "true" &&
        process.env.OMR_COUNTING_ENABLED === "true";
}

function multiPagePreviewEnabled() {
    return process.env.OMR_MULTIPAGE_QR_TEST === "true" &&
        (
            process.env.OMR_COUNTING_ENABLED === "false" ||
            multiPageCountingEnabled()
        );
}

function pageCoordinatesHash(coordinates) {
    const rows = coordinates.map(c => [
        Number(c.coord_id),
        Number(c.candidate_id),
        Number(c.position_id),
        Number(c.max_selection),
        Number(c.page_number),
        c.bubble_code,
        Number(c.x_pos),
        Number(c.y_pos),
        Number(c.width),
        Number(c.height),
        c.candidate_name,
        c.position_name
    ]).sort((a, b) => a[0] - b[0]);

    return crypto.createHash("sha256")
        .update(JSON.stringify(rows))
        .digest("hex");
}

function pageReviewSecret() {
    return crypto
        .createHmac("sha256", process.env.JWT_SECRET)
        .update("campusvote-page-review-v1")
        .digest();
}

function combineVerifiedPages(pages, totalPages) {
    if (
        !Number.isInteger(totalPages) ||
        totalPages < 2 ||
        totalPages > 100 ||
        !Array.isArray(pages) ||
        pages.length !== totalPages
    ) {
        throw new Error("All ballot pages are required.");
    }

    const grouped = new Map();
    const pageNumbers = new Set();
    const pageIds = new Set();
    const candidateIds = new Set();

    const first = pages[0];

    for (const page of pages) {
        const number = Number(page.page_number);

        if (
            page.ballot_id !== first.ballot_id ||
            page.election_id !== first.election_id ||
            page.template_id !== first.template_id ||
            page.user_id !== first.user_id ||
            page.scope_id !== first.scope_id ||
            Number(page.total_pages) !== totalPages ||
            !Number.isInteger(number) ||
            number < 1 ||
            number > totalPages ||
            pageNumbers.has(number) ||
            !page.page_id ||
            pageIds.has(page.page_id) ||
            !Array.isArray(page.page_positions) ||
            !page.page_positions.length
        ) {
            throw new Error(
                "Invalid or duplicate ballot page."
            );
        }

        pageNumbers.add(number);
        pageIds.add(page.page_id);

        for (const position of page.page_positions) {
            const id = Number(position.position_id);
            const max = Number(position.max_selection);

            if (
                !validId(id) || !validId(max) ||
                !Array.isArray(position.candidates) ||
                !position.candidates.length
            ) {
                throw new Error("Invalid page position.");
            }

            if (!grouped.has(id)) {
                grouped.set(id, {
                    position_id: id,
                    position_name: position.position_name,
                    max_selection: max,
                    candidates: []
                });
            }

            const target = grouped.get(id);

            if (
                target.max_selection !== max ||
                target.position_name !== position.position_name
            ) {
                throw new Error(
                    "Position rules do not match."
                );
            }

            for (const candidate of position.candidates) {
                const candidateId =
                    Number(candidate.candidate_id);

                if (
                    !validId(candidateId) ||
                    candidateIds.has(candidateId) ||
                    typeof candidate.filled !== "boolean" ||
                    candidate.unclear !== false
                ) {
                    throw new Error(
                        "Duplicate candidate or unclear shading."
                    );
                }

                candidateIds.add(candidateId);

                target.candidates.push({
                    ...candidate,
                    candidate_id: candidateId
                });
            }
        }
    }

    return validatePositionVotes(grouped);
}

async function analyzeBubbleCoordinates(
    image,
    H,
    coordinates,
    paper
) {
    if (
        !Array.isArray(coordinates) ||
        !coordinates.length
    ) {
        throw new Error(
            "No saved bubble coordinates found."
        );
    }

    /*
     * MAIN PIPELINE CHANGE:
     * OpenCV runs for both actual counting and preview.
     */
    const adaptive = await analyzeBubbles(
        image,
        H,
        coordinates,
        paper
    );

    const measurements = new Map(
        adaptive.candidates.map(item => [
            item.candidate_id,
            item
        ])
    );

    if (measurements.size !== coordinates.length) {
        throw new Error(
            "OpenCV candidate measurements do not match the template."
        );
    }

    const grouped = new Map();
    const seen = new Set();

    for (const coord of coordinates) {
        const candidateId = Number(coord.candidate_id);
        const positionId = Number(coord.position_id);
        const maxSelection = Number(coord.max_selection);

        if (
            !validId(candidateId) ||
            !validId(positionId) ||
            !validId(maxSelection) ||
            seen.has(candidateId)
        ) {
            throw new Error(
                "Invalid or duplicate saved coordinates."
            );
        }

        seen.add(candidateId);

        const measurement = measurements.get(candidateId);

        if (!measurement) {
            throw new Error(
                "Missing OpenCV candidate measurement."
            );
        }

        if (!grouped.has(positionId)) {
            grouped.set(positionId, {
                position_id: positionId,
                position_name: coord.position_name,
                max_selection: maxSelection,
                candidates: []
            });
        }

        const position = grouped.get(positionId);

        if (position.max_selection !== maxSelection) {
            throw new Error(
                "Inconsistent maximum selections."
            );
        }

        position.candidates.push({
            candidate_id: candidateId,
            name: coord.candidate_name,
            filled: measurement.selected,
            unclear: measurement.unclear === true,
            fill_intensity:
                Math.round(measurement.marked * 10000) / 100,
            contrast:
                Math.round(measurement.average * 100) / 100,
            adaptive_dark_percent:
                measurement.adaptive_dark_percent,
            quality_reasons:
                measurement.quality_reasons || []
        });

        if (process.env.OMR_DEBUG === "true") {
            console.info("OMR BUBBLE TEST:", {
                candidate: coord.candidate_name,
                position: coord.position_name,
                selected: measurement.selected,
                unclear: measurement.unclear,
                average: measurement.average,
                marked: measurement.marked,
                baseline: measurement.baseline
            });
        }
    }

    return {
        ...validatePositionVotes(grouped),
        opencv: adaptive
    };
}

/* QR VERIFICATION */


exports.verifyQR = async (req, res) => {
    try {
        const qr = parseQR(req.body?.qr_data);

        const [rows] = await pool.execute(
            `SELECT
                i.ballot_id,
                i.election_id,
                i.template_id,
                i.batch_id,
                i.scope_id,
                i.serial_number,
                i.ballot_number,
                i.status,
                t.total_pages,
                t.paper_size
             FROM issued_ballots i
             JOIN ballot_templates t
               ON t.template_id = i.template_id
              AND t.election_id = i.election_id
             WHERE i.ballot_id = ?
               AND i.election_id = ?
               AND i.template_id = ?
             LIMIT 1`,
            [
                qr.ballot_id,
                qr.election_id,
                qr.template_id
            ]
        );

        if (!rows.length) {
            return res.status(422).json({
                valid: false,
                message: "Unregistered ballot."
            });
        }

        const ballot = rows[0];

        await assertBallotScopeAccess(
            pool,
            req.user,
            ballot
        );

        const totalPages = Number(ballot.total_pages);

        // Validate QR version against template.

        if (
            !Number.isInteger(totalPages) ||
            totalPages < 1 ||
            totalPages > 100 ||
            (qr.version === "CV1" && totalPages !== 1) ||
            (
                qr.version === "CV2" &&
                (
                    totalPages < 2 ||
                    ballot.paper_size !== "A4"
                )
            )
        ) {
            return res.status(422).json({
                valid: false,
                message:
                    "QR version does not match the ballot template."
            });
        }

        let page = null;

        // CV2 PAGE VERIFICATION

        if (qr.version === "CV2") {
            if (!multiPagePreviewEnabled()) {

                return res.status(409).json({
                    valid: false,
                    message:
                        "Multi-page QR verification is not enabled."
                });
            }

            const [pages] = await pool.execute(
                `SELECT
                    p.page_id,
                    p.page_number,
                    p.status
                 FROM issued_ballot_pages p
                 JOIN ballot_template_pages t
                   ON t.template_id = ?
                  AND t.page_number = p.page_number
                 WHERE p.page_id = ?
                   AND p.ballot_id = ?
                 LIMIT 1`,
                [
                    qr.template_id,
                    qr.page_id,
                    qr.ballot_id
                ]
            );

            page = pages[0];

            if (
                !page ||
                !Number.isInteger(Number(page.page_number)) ||
                Number(page.page_number) < 1 ||
                Number(page.page_number) > totalPages
            ) {
                return res.status(422).json({
                    valid: false,
                    message:
                        "Unregistered page or page belongs to another ballot."
                });
            }
        }

        // Existing ballot status protection.

        if (ballot.status === "COUNTED") {
            return res.status(409).json({
                valid: false,
                duplicate: true,
                status: "COUNTED",
                message:
                    "Duplicate ballot. Already counted."
            });
        }

        if (ballot.status === "VOID") {
            return res.status(409).json({
                valid: false,
                status: "VOID",
                message:
                    "This ballot has been voided."
            });
        }

        if (!["ISSUED", "CAST"].includes(ballot.status)) {
            return res.status(409).json({
                valid: false,
                status: ballot.status,
                message:
                    "Ballot is not eligible for scanning."
            });
        }

        if (page && page.status !== "PENDING") {
            return res.status(409).json({
                valid: false,
                message:
                    "Page is not eligible for verification."
            });
        }

        return res.status(200).json({
            valid: true,
            duplicate: false,
            status: ballot.status,

            qr_version: qr.version,

            ballot_id: ballot.ballot_id,
            election_id: ballot.election_id,
            template_id: ballot.template_id,
            scope_id: ballot.scope_id,

            serial_number: ballot.serial_number,
            ballot_number: ballot.ballot_number,

            total_pages: totalPages,
            page_id: page?.page_id ?? null,
            page_number: page
                ? Number(page.page_number)
                : 1,

            page_status: page?.status ?? null,

            message: page
                ? "Registered page verified. No votes saved."
                : "Valid ballot. Ready for OMR analysis."
        });

    } catch (error) {
        if (error.scopeDenied) {
            return res.status(403).json({
                valid: false,
                scope_denied: true,
                message: error.message
            });
        }

        const invalid =
            error.message ===
            "Invalid CampusVote ballot QR code.";

        if (!invalid) {
            console.error(
                "QR verification error:",
                error
            );
        }

        return res.status(invalid ? 422 : 500).json({
            valid: false,
            message: invalid
                ? error.message
                : "QR verification failed."
        });
    }
};

/* MAIN SCAN AND COUNT */

exports.uploadAndProcess = async (req, res) => {
    let db = null;
    let transactionStarted = false;

    const preview = req.omrPreview === true;
    const counting = req.omrCounting === true;

    const timingStart = performance.now();
    const timingMarks = {};

    let previousStage = timingStart;
    let preprocessing = null;

    const markTime = stage => {
        const now = performance.now();
        timingMarks[stage] = Math.round(now - previousStage);
        previousStage = now;
    };

    const processingDetails = () => ({
        processing_ms:
            Math.round(performance.now() - timingStart),

        ...(preprocessing ? { preprocessing } : {}),

        ...(process.env.OMR_TIMING_ENABLED === "true"
            ? { timing_ms: { ...timingMarks } }
            : {})
    });

    const fail = (code, message, extra = {}) =>
        res.status(code).json({
            success: false,
            preview_only: !counting,
            counted: false,
            message,
            ...processingDetails(),
            ...extra
        });

    const reject = (status, message, extra = {}) => {
        const error = new Error(message);
        error.httpStatus = status;
        Object.assign(error, extra);
        throw error;
    };

    try {
        if (preview === counting) {
            return fail(
                403,
                "Invalid OMR processing mode."
            );
        }

        if (
            counting &&
            process.env.OMR_COUNTING_ENABLED !== "true"
        ) {
            return fail(
                403,
                "Live counting is disabled."
            );
        }

        const electionId = Number(req.body?.election_id);
        const templateId = Number(req.body?.template_id);

        if (
            !req.file?.path ||
            !validId(electionId) ||
            !validId(templateId)
        ) {
            return fail(
                400,
                "Ballot image, election ID and template ID are required."
            );
        }

        let qr;
        let prepared;

        try {
            prepared = await prepareBallotImage(
                req.file.path
            );

            preprocessing = prepared.preprocessing;
            markTime("preprocess_ms");

            if (
                Math.min(
                    prepared.image.width,
                    prepared.image.height
                ) < 500 ||
                Math.max(
                    prepared.image.width,
                    prepared.image.height
                ) < 700
            ) {
                return fail(
                    422,
                    "Ballot image is too small. Move closer and keep all four markers visible."
                );
            }

            const decodedQR = await readImageQR(
                prepared.image,
                { timeoutMs: 6000 }
            );

            qr = parseQR(decodedQR.data);

            prepared = orientPreparedBallot(
                prepared,
                decodedQR.location
            );

            preprocessing = {
                ...prepared.preprocessing,
                qr_attempts: decodedQR.attempts,
                qr_elapsed_ms: decodedQR.elapsedMs
            };

            markTime("qr_ms");
        } catch (error) {
            markTime(
                prepared ? "qr_ms" : "preprocess_ms"
            );

            return fail(
                error.httpStatus || 422,
                error.message
            );
        }

        if (
            qr.election_id !== electionId ||
            qr.template_id !== templateId
        ) {
            return fail(
                422,
                "QR does not match the selected election or template."
            );
        }

        const multiPage = qr.version === "CV2";

        if (
            multiPage &&
            (
                !preview ||
                counting ||
                !multiPagePreviewEnabled()
            )
        ) {
            return fail(
                409,
                "Multi-page preview is disabled. No votes saved."
            );
        }

        db = await pool.getConnection();


        const [ballots] = await db.execute(
            `SELECT ballot_id, election_id, template_id,
                    batch_id, scope_id, serial_number, status
             FROM issued_ballots
             WHERE ballot_id = ?
               AND election_id = ?
               AND template_id = ?
             LIMIT 1`,
            [qr.ballot_id, electionId, templateId]
        );

        if (!ballots.length) {
            return fail(
                422,
                "Unregistered ballot."
            );
        }

        await assertBallotScopeAccess(
            db,
            req.user,
            ballots[0]
        );

        const ballotStatus = ballots[0].status;

        if (
            !["ISSUED", "CAST"].includes(ballotStatus)
        ) {
            return fail(
                409,
                "Ballot is not eligible for scanning.",
                {
                    status: ballotStatus,
                    duplicate: ballotStatus === "COUNTED"
                }
            );
        }


        let pageNumber = 1;

        if (multiPage) {
            const [pages] = await db.execute(
                `SELECT p.page_number, p.status
         FROM issued_ballot_pages p
         JOIN ballot_template_pages t
           ON t.template_id = ?
          AND t.page_number = p.page_number
         WHERE p.page_id = ?
           AND p.ballot_id = ?
         LIMIT 1`,
                [
                    templateId,
                    qr.page_id,
                    qr.ballot_id
                ]
            );

            if (
                !pages.length ||
                pages[0].status !== "PENDING" ||
                !validId(pages[0].page_number)
            ) {
                return fail(
                    422,
                    "Invalid or unavailable ballot page."
                );
            }

            pageNumber = Number(pages[0].page_number);
        }

        const record = await getTemplateCoordinates(
            db,
            templateId,
            electionId,
            pageNumber
        );

        if (!record) {
            return fail(
                404,
                "Ballot template not found."
            );
        }

        const totalPages = Number(
            record.template.total_pages
        );

        if (
            !Number.isInteger(totalPages) ||
            totalPages < 1 ||
            totalPages > 100 ||
            (!multiPage && totalPages !== 1) ||
            (
                multiPage &&
                (
                    totalPages < 2 ||
                    pageNumber > totalPages ||
                    record.template.paper_size !== "A4"
                )
            )
        ) {
            return fail(
                422,
                "QR does not match the ballot template pages."
            );
        }


        const paperSize = String(
            record.template.paper_size || ""
        ).toUpperCase();

        if (!["A4", "A5"].includes(paperSize)) {
            return fail(
                422,
                "Only A4 and A5 portrait ballots are supported."
            );
        }

        if (
            !Array.isArray(record.coordinates) ||
            !record.coordinates.length
        ) {
            return fail(
                422,
                "No saved bubble coordinates found."
            );
        }

        const paper = PAPER_DIMENSIONS[paperSize];
        const oldX = Math.round(mm(18));

        const savedX = record.coordinates.map(
            coordinate => Number(coordinate.x_pos)
        );

        if (
            paperSize === "A5" &&
            savedX.every(x => x === oldX)
        ) {
            return fail(
                422,
                "This template uses the old A5 landscape layout."
            );
        }

        // Release read connection during image processing.
        db.release();
        db = null;

        markTime("template_lookup_ms");

        const image = prepared.image;

        const info = {
            width: image.width,
            height: image.height
        };

        let marks;
        let H;

        try {
            /*
             * SHADOW CHANGE:
             * Dynamic marker mask replaces the old fixed threshold.
             */
            marks = await findMarkers(image, paperSize);

            if (
                !Array.isArray(marks) ||
                marks.length !== 4
            ) {
                throw new Error(
                    "Four registration markers are required."
                );
            }


            const layout = MARKER_LAYOUTS[paperSize];

            const markerPoints = [
                {
                    x: mm(layout.left + 1.5),
                    y: mm(layout.top + 1.5)
                },
                {
                    x: mm(layout.right + 1.5),
                    y: mm(layout.top + 1.5)
                },
                {
                    x: mm(layout.left + 1.5),
                    y: mm(layout.bottom + 1.5)
                },
                {
                    x: mm(layout.right + 1.5),
                    y: mm(layout.bottom + 1.5)
                }
            ];

            const distance = (a, b) => Math.hypot(
                a.x - b.x,
                a.y - b.y
            );

            const top = distance(marks[0], marks[1]);
            const bottom = distance(marks[2], marks[3]);
            const left = distance(marks[0], marks[2]);
            const right = distance(marks[1], marks[3]);

            const measuredRatio =
                ((top + bottom) / 2) /
                ((left + right) / 2);

            const expectedRatio =
                (
                    markerPoints[1].x -
                    markerPoints[0].x
                ) /
                (
                    markerPoints[2].y -
                    markerPoints[0].y
                );

            // Use the same tolerance constants as candidate selection.
            if (
                !Number.isFinite(measuredRatio) ||
                Math.abs(
                    measuredRatio - expectedRatio
                ) > ALIGNMENT_LIMITS.ratioError ||
                Math.abs(top - bottom) /
                Math.max(top, bottom) >
                ALIGNMENT_LIMITS.widthError ||
                Math.abs(left - right) /
                Math.max(left, right) >
                ALIGNMENT_LIMITS.heightError
            ) {
                throw new Error(
                    `Registration markers do not match one ${paperSize} portrait ballot.`
                );
            }

            H = homography(markerPoints, marks);

            // Bind QR identity to the same detected page.
            const inverseH = homography(
                marks,
                markerPoints
            );

            const qrCorners = [
                "topLeftCorner",
                "topRightCorner",
                "bottomLeftCorner",
                "bottomRightCorner"
            ].map(key => prepared.qrLocation[key]);

            if (qrCorners.some(point => !point)) {
                throw new Error(
                    "QR corners could not be verified against the ballot."
                );
            }

            const pageQrCorners = qrCorners.map(
                point => project(
                    inverseH,
                    point.x,
                    point.y
                )
            );

            if (
                pageQrCorners.some(point =>
                    !point ||
                    ![point.x, point.y].every(Number.isFinite) ||
                    point.x < 0 ||
                    point.x > paper.width ||
                    point.y < 0 ||
                    point.y > paper.height
                )
            ) {
                throw new Error(
                    "QR lies outside the detected ballot frame. Photograph one complete A5 ballot."
                );
            }

            const qrCenter = project(
                inverseH,
                qrCorners.reduce(
                    (sum, point) => sum + point.x,
                    0
                ) / 4,
                qrCorners.reduce(
                    (sum, point) => sum + point.y,
                    0
                ) / 4
            );

            if (
                !qrCenter ||
                ![qrCenter.x, qrCenter.y].every(Number.isFinite) ||
                qrCenter.x < paper.width * 0.55 ||
                qrCenter.x > paper.width ||
                qrCenter.y < 0 ||
                qrCenter.y > paper.height * 0.25
            ) {
                throw new Error(
                    "QR and markers do not belong to one upright A5 ballot. Photograph one ballot only."
                );
            }

            markTime("alignment_ms");
        } catch (error) {
            markTime("alignment_ms");

            return fail(
                422,
                "Alignment failed. Retake the photo. " +
                error.message,
                (
                    process.env.OMR_TIMING_ENABLED === "true" &&
                    error.diagnostics
                )
                    ? {
                        alignment_diagnostic:
                            error.diagnostics
                    }
                    : {}
            );
        }

        let analysis;

        try {
            /*
             * MAIN PIPELINE CHANGE:
             * This awaits OpenCV for both preview and counting.
             */
            analysis = await analyzeBubbleCoordinates(
                image,
                H,
                record.coordinates,
                paper
            );

            markTime("bubble_analysis_ms");
        } catch (error) {
            markTime("bubble_analysis_ms");

            return fail(
                error.httpStatus || 422,
                "Bubble analysis failed. " + error.message
            );
        }

        // Optional diagnostics reuse the main result.
        const openCvDiagnostic = analysis.opencv;

        markTime("preview_diagnostic_ms");

        const { positions, votes } = analysis;

        if (multiPage) {
            const unclear = positions.some(
                position => position.unclear
            );

            const pagePositions = positions.map(position => ({
                position_id: position.position_id,
                position_name: position.position_name,
                max_selection: position.max_selection,
                candidates: position.candidates
            }));

            const pageReviewToken = unclear
                ? null
                : jwt.sign(
                    {
                        purpose: "omr-page-review",
                        user_id: Number(req.user.id),
                        election_id: electionId,
                        template_id: templateId,
                        ballot_id: qr.ballot_id,
                        scope_id: ballots[0].scope_id,
                        page_id: qr.page_id,
                        page_number: pageNumber,
                        total_pages: totalPages,
                        page_positions: pagePositions,
                        coordinates_hash: pageCoordinatesHash(record.coordinates)
                    },
                    pageReviewSecret(),
                    {
                        algorithm: "HS256",
                        audience: "campusvote-omr-page",
                        expiresIn: "15m"
                    }
                );

            return res.status(unclear ? 422 : 200).json({
                success: !unclear,
                valid: !unclear,
                preview_only: true,
                counted: false,
                can_confirm: false,
                review_token: null,
                saved_votes: 0,
                review_required: unclear,
                qr_version: "CV2",
                election_id: electionId,
                template_id: templateId,
                ballot_id: qr.ballot_id,
                page_id: qr.page_id,
                page_number: pageNumber,
                total_pages: totalPages,
                page_positions: pagePositions,
                page_review_token: pageReviewToken,
                message: unclear
                    ? "Unclear shading. Retake this page."
                    : "Page analyzed. No votes saved.",

                ...processingDetails()
            });
        }



        const needsReview = positions.filter(
            position => position.unclear
        );

        const isBlankBallot =
            positions.length > 0 &&
            positions.every(
                position => position.result === "BLANK"
            );

        if (needsReview.length > 0) {
            return fail(
                422,
                "Unclear shading detected. Please retake the ballot.",
                {
                    review_required: true,
                    positions
                }
            );
        }

        if (votes.length === 0 && !isBlankBallot) {
            return fail(
                422,
                "No valid votes detected.",
                {
                    positions,
                    reason: "NO_VALID_VOTES"
                }
            );
        }

        // Bind the review to the exact uploaded image.
        const imageHash = crypto
            .createHash("sha256")
            .update(await fs.readFile(req.file.path))
            .digest("hex");

        // Bind the review to the detected selections.
        const reviewPositions = positions.map(position => ({
            position_id: Number(position.position_id),
            result: position.result,

            selected: position.candidates
                .filter(candidate => candidate.filled)
                .map(candidate => Number(candidate.candidate_id))
                .sort((a, b) => a - b)
        })).sort(
            (a, b) => a.position_id - b.position_id
        );

        const reviewHash = crypto
            .createHash("sha256")
            .update(JSON.stringify(reviewPositions))
            .digest("hex");

        const reviewSecret = crypto
            .createHmac("sha256", process.env.JWT_SECRET)
            .update("campusvote-ballot-review-v1")
            .digest();

        let reviewToken = null;

        if (preview) {
            const [[currentElection]] = await pool.execute(
                `SELECT status, scanning_open,
                scanning_closed_at, is_current,
                archived_at
         FROM elections
         WHERE election_id = ?`,
                [electionId]
            );

            const canConfirm =
                process.env.OMR_COUNTING_ENABLED === "true" &&
                currentElection &&
                Number(currentElection.is_current) === 1 &&
                Number(currentElection.scanning_open) === 1 &&
                !currentElection.scanning_closed_at &&
                !currentElection.archived_at &&
                ["active", "completed"].includes(
                    String(currentElection.status).toLowerCase()
                );

            if (canConfirm) {
                reviewToken = jwt.sign(
                    {
                        purpose: "ballot_review",
                        user_id: Number(req.user.id),
                        election_id: electionId,
                        template_id: templateId,
                        ballot_id: qr.ballot_id,
                        scope_id: ballots[0].scope_id,
                        image_hash: imageHash,
                        review_hash: reviewHash
                    },
                    reviewSecret,
                    {
                        algorithm: "HS256",
                        audience: "campusvote-omr",
                        expiresIn: "10m"
                    }
                );
            }
        }

        if (counting) {
            let review;

            try {
                review = jwt.verify(
                    String(req.body?.review_token || ""),
                    reviewSecret,
                    {
                        algorithms: ["HS256"],
                        audience: "campusvote-omr"
                    }
                );
            } catch (_) {
                return fail(
                    403,
                    "Ballot review is missing or expired. Scan and validate again."
                );
            }

            if (
                review.purpose !== "ballot_review" ||
                review.user_id !== Number(req.user.id) ||
                review.election_id !== electionId ||
                review.template_id !== templateId ||
                review.ballot_id !== qr.ballot_id ||
                review.scope_id !== ballots[0].scope_id ||
                review.image_hash !== imageHash ||
                review.review_hash !== reviewHash
            ) {
                return fail(
                    403,
                    "Ballot does not match the reviewed scan. Validate again."
                );
            }
        }


        if (counting) {
            db = await pool.getConnection();
            await db.beginTransaction();
            transactionStarted = true;

            const [elections] = await db.execute(
                `SELECT
                    status,
            scanning_open,
            scanning_closed_at,
            is_current,
            archived_at
                 FROM elections
                 WHERE election_id = ?
            LIMIT 1
                 FOR UPDATE`,
                [electionId]
            );

            const election = elections[0];

            const scanningAllowed =
                !!election &&
                Number(election.is_current) === 1 &&
                Number(election.scanning_open) === 1 &&
                !election.scanning_closed_at &&
                !election.archived_at &&
                ["active", "completed"].includes(
                    String(election.status).toLowerCase()
                );

            if (!scanningAllowed) {
                reject(
                    403,
                    "Election scanning is closed. No votes saved."
                );
            }


            const [locked] = await db.execute(
                `SELECT ballot_id, election_id, template_id,
                        batch_id, scope_id, status
                 FROM issued_ballots
                 WHERE ballot_id = ?
                   AND election_id = ?
                   AND template_id = ?
                 LIMIT 1
                 FOR UPDATE`,
                [qr.ballot_id, electionId, templateId]
            );

            if (!locked.length) {
                reject(
                    422,
                    "Unregistered ballot."
                );
            }

            await assertBallotScopeAccess(
                db,
                req.user,
                locked[0],
                true
            );
            if (locked[0].scope_id !== ballots[0].scope_id) {
                reject(
                    409,
                    "Ballot department changed. Validate again."
                );
            }

            if (
                !["ISSUED", "CAST"].includes(
                    locked[0].status
                )
            ) {
                reject(
                    409,
                    "Duplicate, void or unavailable ballot.",
                    {
                        duplicate:
                            locked[0].status === "COUNTED"
                    }
                );
            }

            // Save candidate votes only when selections exist.
            if (votes.length > 0) {
                const candidateIds = votes.map(
                    vote => vote.candidate_id
                );

                const candidatePlaceholders =
                    candidateIds.map(() => "?").join(",");

                const [candidateRows] = await db.execute(
                    `SELECT c.candidate_id, c.position_id
         FROM candidates c
         INNER JOIN positions p
            ON p.position_id = c.position_id
         WHERE c.candidate_id IN (${candidatePlaceholders})
           AND c.election_id = ?
           AND p.election_id = ?`,
                    [
                        ...candidateIds,
                        electionId,
                        electionId
                    ]
                );

                const validCandidates = new Map(
                    candidateRows.map(row => [
                        Number(row.candidate_id),
                        Number(row.position_id)
                    ])
                );

                if (
                    votes.some(vote =>
                        validCandidates.get(vote.candidate_id) !==
                        vote.position_id
                    )
                ) {
                    reject(
                        422,
                        "Invalid candidate or position for this election."
                    );
                }

                const votePlaceholders = votes.map(
                    () => "(?, ?, ?, ?)"
                ).join(",");

                const voteValues = votes.flatMap(vote => [
                    qr.ballot_id,
                    vote.candidate_id,
                    vote.position_id,
                    vote.fill_intensity
                ]);

                await db.execute(
                    `INSERT INTO ballot_votes (
            ballot_id,
            candidate_id,
            position_id,
            fill_intensity
        )
        VALUES ${votePlaceholders}`,
                    voteValues
                );
            }

            const [updated] = await db.execute(
                `UPDATE issued_ballots
            SET
            status = 'COUNTED',
                counted_at = CURRENT_TIMESTAMP,
                cast_at = COALESCE(
                    cast_at,
                    CURRENT_TIMESTAMP
                )
                 WHERE ballot_id = ?
                AND election_id = ?
                    AND template_id = ?
                        AND status IN('ISSUED', 'CAST')`,
                [qr.ballot_id, electionId, templateId]
            );

            if (updated.affectedRows !== 1) {
                reject(
                    409,
                    "Ballot status update failed."
                );
            }

            await db.commit();
            transactionStarted = false;
        }

        markTime("database_processing_ms");

        const selectedBubbles = positions.reduce(
            (total, position) =>
                total + position.marked,
            0
        );

        const overvotes = positions.filter(
            position => position.overvoted
        ).length;

        const skippedPositions = positions.filter(
            position =>
                position.result.startsWith("SKIPPED")
        ).length;

        return res.status(200).json({
            success: true,
            valid: true,
            preview_only: !counting,
            counted: counting,
            duplicate: false,

            ...processingDetails(),

            election_id: electionId,
            template_id: templateId,
            ballot_id: qr.ballot_id,

            status: counting ? "COUNTED" : ballotStatus,

            paper_size: paperSize,

            source: {
                width: info.width,
                height: info.height
            },

            markers_detected: marks.length,
            omr_method: analysis.opencv.method,
            marker_detection: marks.diagnostics,
            sensitivity: "Adaptive balanced",

            selected_bubbles: selectedBubbles,
            overvotes,
            skipped_positions: skippedPositions,

            review_required: needsReview.length > 0,

            unclear_positions: needsReview.map(
                position => position.position_name
            ),

            saved_votes: counting ? votes.length : 0,
            review_token: reviewToken,
            can_confirm: preview && Boolean(reviewToken),
            detected_votes: votes.length,

            blank_ballot: isBlankBallot,

            blank_positions: positions.filter(
                position => position.result === "BLANK"
            ).length,

            positions,

            ...(
                preview &&
                    process.env.OMR_OPENCV_DIAGNOSTICS === "true"
                    ? {
                        opencv_diagnostic: openCvDiagnostic
                    }
                    : {}
            ),

            message: counting
                ? `Ballot counted successfully. ${votes.length} votes saved.`
                : reviewToken
                    ? "Validation successful. Review the detected selections before counting."
                    : "Preview complete. Counting is currently unavailable."

        });
    } catch (error) {
        if (db && transactionStarted) {
            try {
                await db.rollback();
                transactionStarted = false;
            } catch (rollbackError) {
                console.error(
                    "OMR rollback failed:",
                    rollbackError
                );
            }
        }

        console.error(
            "OMR processing error:",
            error
        );

        if (error.httpStatus) {
            return fail(
                error.httpStatus,
                error.message,
                {
                    duplicate:
                        error.duplicate === true,
                    scope_denied: error.scopeDenied === true
                }
            );
        }

        if (error.code === "ER_DUP_ENTRY") {
            return fail(
                409,
                "Duplicate vote record. No votes saved.",
                { duplicate: true }
            );
        }

        return fail(
            500,
            "OMR processing failed. Check backend logs."
        );
    } finally {
        if (
            process.env.OMR_TIMING_ENABLED === "true"
        ) {
            console.info(
                "OMR processing timings:",
                {
                    mode: counting ? "COUNTING" : "PREVIEW",
                    status: res.statusCode,
                    total_ms: Math.round(
                        performance.now() - timingStart
                    ),
                    stage_ms: timingMarks
                }
            );
        }

        if (db) {
            db.release();
        }

        if (req.file?.path) {
            try {
                await fs.unlink(req.file.path);
            } catch (error) {
                console.error(
                    "OMR cleanup error:",
                    error.message
                );
            }
        }
    }
};


async function processCollectedPages(
    req, res, counting = false
) {
    res.set("Cache-Control", "no-store");

    const fail = (code, message, extra = {}) =>
        res.status(code).json({
            success: false,
            counted: false,
            saved_votes: 0,
            message,
            ...extra
        });

    if (
        !multiPagePreviewEnabled() ||
        (counting && !multiPageCountingEnabled())
    ) {
        return fail(403, "Multi-page operation is disabled.");
    }

    const tokens = req.body?.page_review_tokens;

    if (
        !validId(req.user?.id) ||
        !Array.isArray(tokens) ||
        tokens.length < 2 ||
        tokens.length > 100 ||
        tokens.some(t =>
            typeof t !== "string" ||
            !t.length ||
            t.length > 65536
        )
    ) {
        return fail(400, "All page review tokens are required.");
    }

    let pages, combined, reviewsHash;

    try {
        pages = tokens.map(token =>
            jwt.verify(token, pageReviewSecret(), {
                algorithms: ["HS256"],
                audience: "campusvote-omr-page",
                maxAge: "15m"
            })
        );

        if (pages.some(p =>
            p.purpose !== "omr-page-review" ||
            p.user_id !== Number(req.user.id) ||
            !Number.isInteger(p.exp) ||
            !/^[a-f0-9]{64}$/.test(p.coordinates_hash || "")
        )) {
            return fail(
                403,
                "Invalid page review. Scan all pages again."
            );
        }

        pages.sort((a, b) =>
            a.page_number - b.page_number
        );

        combined = combineVerifiedPages(
            pages,
            Number(pages[0].total_pages)
        );

        reviewsHash = crypto.createHash("sha256")
            .update(JSON.stringify([...tokens].sort()))
            .digest("hex");

        if (counting) {
            const confirmation = jwt.verify(
                req.body?.confirmation_token,
                pageReviewSecret(),
                {
                    algorithms: ["HS256"],
                    audience: "campusvote-omr-combined",
                    maxAge: "5m"
                }
            );

            if (
                confirmation.purpose !== "omr-combined-review" ||
                confirmation.user_id !== Number(req.user.id) ||
                confirmation.ballot_id !== pages[0].ballot_id ||
                confirmation.reviews_hash !== reviewsHash ||
                !Number.isInteger(confirmation.exp)
            ) {
                throw new Error("Review mismatch.");
            }
        }

    } catch (_) {
        return fail(
            422,
            "Invalid, expired or incomplete reviews. Validate again."
        );
    }

    const first = pages[0];

    const blank = combined.positions.every(
        p => p.result === "BLANK"
    );

    const eligible =
        blank || combined.votes.length > 0;

    let db;
    let transactionStarted = false;
    let commitAttempted = false;

    try {
        db = await pool.getConnection();

        if (counting) {
            await db.beginTransaction();
            transactionStarted = true;
        }

        const lock = counting ? "FOR UPDATE" : "";

        const [[election]] = await db.execute(
            `SELECT status, scanning_open,
                    scanning_closed_at,
                    is_current, archived_at
             FROM elections
             WHERE election_id = ?
             LIMIT 1 ${lock}`,
            [first.election_id]
        );

        const current =
            election &&
            Number(election.is_current) === 1 &&
            !election.archived_at;

        const scanningAllowed =
            current &&
            Number(election.scanning_open) === 1 &&
            !election.scanning_closed_at &&
            ["active", "completed"].includes(
                String(election.status).toLowerCase()
            );

        if (!current || (counting && !scanningAllowed)) {
            return fail(
                403,
                "Election scanning is unavailable."
            );
        }

        const [[ballot]] = await db.execute(
            `SELECT i.ballot_id, i.election_id,
                    i.template_id, i.scope_id,
                    i.batch_id, i.status,
                    t.total_pages, t.paper_size
             FROM issued_ballots i
             JOIN ballot_templates t
               ON t.template_id = i.template_id
              AND t.election_id = i.election_id
             WHERE i.ballot_id = ?
               AND i.election_id = ?
               AND i.template_id = ?
             LIMIT 1 ${lock}`,
            [
                first.ballot_id,
                first.election_id,
                first.template_id
            ]
        );

        if (!ballot) {
            return fail(404, "Unregistered ballot.");
        }

        await assertBallotScopeAccess(
            db, req.user, ballot, counting
        );

        if (ballot.status === "COUNTED") {
            return fail(
                409,
                "Ballot already counted.",
                {
                    duplicate: true,
                    status: "COUNTED"
                }
            );
        }

        if (
            !["ISSUED", "CAST"].includes(ballot.status) ||
            ballot.scope_id !== first.scope_id ||
            Number(ballot.total_pages) !== pages.length ||
            ballot.paper_size !== "A4"
        ) {
            return fail(
                409,
                "Ballot is no longer available."
            );
        }

        const [registered] = await db.execute(
            `SELECT p.page_id, p.page_number, p.status
             FROM issued_ballot_pages p
             JOIN ballot_template_pages t
               ON t.template_id = ?
              AND t.page_number = p.page_number
             WHERE p.ballot_id = ?
             ORDER BY p.page_number ${lock}`,
            [
                first.template_id,
                first.ballot_id
            ]
        );

        if (
            registered.length !== pages.length ||
            pages.some(page => !registered.some(row =>
                row.page_id === page.page_id &&
                Number(row.page_number) ===
                Number(page.page_number) &&
                row.status === "PENDING"
            ))
        ) {
            return fail(
                409,
                "Registered pages do not match."
            );
        }

        for (const page of pages) {
            const record = await getTemplateCoordinates(
                db,
                first.template_id,
                first.election_id,
                Number(page.page_number),
                counting
            );

            const detected = page.page_positions.flatMap(pos =>
                pos.candidates.map(c => ({
                    id: Number(c.candidate_id),
                    position: Number(pos.position_id),
                    max: Number(pos.max_selection),
                    name: c.name,
                    title: pos.position_name
                }))
            );

            if (
                !record ||
                pageCoordinatesHash(record.coordinates) !==
                page.coordinates_hash ||
                record.coordinates.length !== detected.length ||
                detected.some(d => !record.coordinates.some(c =>
                    d.id === Number(c.candidate_id) &&
                    d.position === Number(c.position_id) &&
                    d.max === Number(c.max_selection) &&
                    d.name === c.candidate_name &&
                    d.title === c.position_name
                ))
            ) {
                return fail(
                    409,
                    "Template changed. Scan all pages again."
                );
            }
        }

        // FINAL DATABASE COUNTING

        if (counting) {
            if (!eligible) {
                return fail(
                    422,
                    "No valid votes detected."
                );
            }

            if (pages.some(p =>
                p.exp <= Math.floor(Date.now() / 1000)
            )) {
                return fail(
                    422,
                    "Page reviews expired. Scan all pages again."
                );
            }

            const [existing] = await db.execute(
                `SELECT vote_id
                 FROM ballot_votes
                 WHERE ballot_id = ?
                 LIMIT 1 FOR UPDATE`,
                [first.ballot_id]
            );

            if (existing.length) {
                return fail(
                    409,
                    "Existing vote records require reconciliation."
                );
            }

            for (const vote of combined.votes) {
                if (
                    !Number.isFinite(vote.fill_intensity) ||
                    vote.fill_intensity < 0 ||
                    vote.fill_intensity > 100
                ) {
                    return fail(
                        422,
                        "Invalid bubble measurement."
                    );
                }
            }

            if (combined.votes.length) {
                const placeholders = combined.votes
                    .map(() => "(?, ?, ?, ?)")
                    .join(",");

                const [inserted] = await db.execute(
                    `INSERT INTO ballot_votes
                     (
                         ballot_id,
                         candidate_id,
                         position_id,
                         fill_intensity
                     )
                     VALUES ${placeholders}`,
                    combined.votes.flatMap(v => [
                        first.ballot_id,
                        v.candidate_id,
                        v.position_id,
                        v.fill_intensity
                    ])
                );

                if (
                    inserted.affectedRows !==
                    combined.votes.length
                ) {
                    throw new Error("Vote insert mismatch.");
                }
            }

            const [updatedPages] = await db.execute(
                `UPDATE issued_ballot_pages
                 SET status = 'COUNTED'
                 WHERE ballot_id = ?
                   AND status = 'PENDING'`,
                [first.ballot_id]
            );

            if (
                updatedPages.affectedRows !== pages.length
            ) {
                throw new Error("Page status update mismatch.");
            }

            const [updatedBallot] = await db.execute(
                `UPDATE issued_ballots
                 SET status = 'COUNTED',
                     counted_at = CURRENT_TIMESTAMP,
                     cast_at = COALESCE(
                         cast_at,
                         CURRENT_TIMESTAMP
                     )
                 WHERE ballot_id = ?
                   AND election_id = ?
                   AND template_id = ?
                   AND status IN ('ISSUED', 'CAST')`,
                [
                    first.ballot_id,
                    first.election_id,
                    first.template_id
                ]
            );

            if (updatedBallot.affectedRows !== 1) {
                throw new Error("Ballot status update mismatch.");
            }

            commitAttempted = true;
            await db.commit();
            transactionStarted = false;
        }

        // Diagnostic-only logging for CV2 combined preview.
        // Never log JWTs, voter selections, or secret values.
        if (!counting) {
            const multiPageEnabled = multiPageCountingEnabled();
            const countBlockedReasons = [];

            if (!eligible) {
                countBlockedReasons.push("NO_ELIGIBLE_SELECTIONS");
            }
            if (!scanningAllowed) {
                countBlockedReasons.push("ELECTION_SCANNING_NOT_ALLOWED");
            }
            if (!multiPageEnabled) {
                countBlockedReasons.push("MULTIPAGE_COUNT_FLAG_DISABLED");
            }

            console.info("MULTIPAGE COUNT DIAGNOSTICS:", {
                election_id: first.election_id,
                eligible: Boolean(eligible),
                scanningAllowed: Boolean(scanningAllowed),
                election_status: election?.status ?? null,
                is_current: Number(election?.is_current) === 1,
                scanning_open: Number(election?.scanning_open) === 1,
                scanning_closed: Boolean(election?.scanning_closed_at),
                archived: Boolean(election?.archived_at),
                multipage_count_enabled: multiPageEnabled,
                qr_enabled: process.env.OMR_MULTIPAGE_QR_TEST === "true",
                count_test_enabled: process.env.OMR_MULTIPAGE_COUNT_TEST === "true",
                counting_enabled: process.env.OMR_COUNTING_ENABLED === "true",
                disabled_reasons: countBlockedReasons
            });
        }

        const canConfirm =
            !counting &&
            eligible &&
            scanningAllowed &&
            multiPageCountingEnabled();

        const confirmationToken = canConfirm
            ? jwt.sign(
                {
                    purpose: "omr-combined-review",
                    user_id: Number(req.user.id),
                    ballot_id: first.ballot_id,
                    reviews_hash: reviewsHash
                },
                pageReviewSecret(),
                {
                    algorithm: "HS256",
                    audience: "campusvote-omr-combined",
                    expiresIn: "5m"
                }
            )
            : null;

        return res.json({
            success: true,
            valid: eligible,
            preview_only: !counting,
            counted: counting,
            can_confirm: canConfirm,
            saved_votes: counting
                ? combined.votes.length
                : 0,

            qr_version: "CV2",
            election_id: first.election_id,
            template_id: first.template_id,
            ballot_id: first.ballot_id,
            total_pages: pages.length,

            status: counting
                ? "COUNTED"
                : ballot.status,

            confirmation_token: confirmationToken,

            positions: combined.positions.map(pos => ({
                ...pos,
                result:
                    !counting && pos.result === "COUNTED"
                        ? "VALID"
                        : pos.result,

                recorded: counting ? pos.recorded : 0
            })),

            valid_selections: combined.votes.length,

            message: counting
                ? "Ballot counted successfully."
                : eligible
                    ? "Combined review complete. No votes saved."
                    : "No valid votes detected. No votes saved."
        });

    } catch (error) {
        if (error.scopeDenied) {
            return fail(403, error.message);
        }

        console.error(
            "Multi-page operation failed:",
            error.code || error.name
        );

        return res.status(500).json({
            success: false,
            counted: commitAttempted ? null : false,

            message: commitAttempted
                ? "Counting status unknown. Check Ballot Status."
                : "Multi-page operation failed. No votes confirmed."
        });

    } finally {
        if (db) {
            try {
                if (transactionStarted) {
                    await db.rollback();
                }

                db.release();

            } catch (_) {
                db.destroy();
            }
        }
    }
}

exports.validatePages = (req, res) =>
    processCollectedPages(req, res, false);

exports.countPages = (req, res) =>
    processCollectedPages(req, res, true);


/* LIVE TALLIES */

exports.getLiveTallies = async (req, res) => {
    try {
        const electionId = Number(
            req.params.election_id
        );

        if (!validId(electionId)) {
            return res.status(400).json({
                success: false,
                message: "Invalid election ID."
            });
        }

        const [elections] = await pool.execute(
            `SELECT election_id
             FROM elections
             WHERE election_id = ?
                LIMIT 1`,
            [electionId]
        );

        if (!elections.length) {
            return res.status(404).json({
                success: false,
                message: "Election not found."
            });
        }

        const [rows] = await pool.execute(
            `SELECT
            p.position_id,
                p.title AS position_name,
                    c.candidate_id,
                    c.name AS candidate_name,
                        COUNT(DISTINCT bv.ballot_id) AS total_votes
             FROM positions p
             INNER JOIN candidates c
                ON c.position_id = p.position_id
               AND c.election_id = p.election_id
             LEFT JOIN ballot_votes bv
                ON bv.position_id = p.position_id
               AND bv.candidate_id = c.candidate_id
               AND EXISTS(
                            SELECT 1
                   FROM issued_ballots ib
                   WHERE ib.ballot_id = bv.ballot_id
                     AND ib.election_id = p.election_id
                     AND ib.status = 'COUNTED'
                        )
             WHERE p.election_id = ?
                GROUP BY
            p.position_id,
                p.title,
                c.candidate_id,
                c.name
             ORDER BY
            p.position_id ASC,
                total_votes DESC,
                    c.name ASC`,
            [electionId]
        );

        const tallies = rows.map(row => ({
            election_id: electionId,
            position_id: Number(row.position_id),
            position_name: row.position_name,
            candidate_id: Number(row.candidate_id),
            candidate_name: row.candidate_name,
            total_votes: Number(row.total_votes)
        }));

        return res.status(200).json({
            success: true,
            election_id: electionId,
            tallies
        });
    } catch (error) {
        console.error(
            "Live tallies error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to load live tallies."
        });
    }
};