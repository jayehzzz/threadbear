// The share animation as a video: H.264 in an MP4, which X, Slack and Messages
// all take. Encoded in software on every system, never by the Mac's own video
// chip: that's crashed a Mac outright (17 Nov).
use super::art::{ShareArtist, Sheet};
use mp4::{AvcConfig, MediaConfig, Mp4Config, Mp4Sample, Mp4Writer, TrackConfig, TrackType};
use openh264::encoder::{
    BitRate, Complexity, Encoder, EncoderConfig, FrameRate, IntraFramePeriod, Profile, QpRange,
    UsageType, VuiConfig,
};
use openh264::formats::YUVSlices;
use openh264::OpenH264API;
use resvg::tiny_skia::Pixmap;
use std::io::Cursor;
use std::sync::Arc;
use threadbear_core::quilt::{Share, SHARE_SIZE};

const FPS: u32 = 30;
/// 1280 by 720.
const SCALE: f32 = 1280. / SHARE_SIZE.0 as f32;
const NAL_TYPE: u8 = 0x1f;
const SETTINGS: u8 = 7;
const PICTURE_SETTINGS: u8 = 8;

type Error = Box<dyn std::error::Error + Send + Sync>;

/// A frame as video keeps it: brightness for every pixel, colour for every
/// four (BT.709, as HD video is).
struct Yuv {
    y: Vec<u8>,
    u: Vec<u8>,
    v: Vec<u8>,
}

/// The page behind every frame is solid, so its pixels are read as drawn. Plain
/// loops into vectors already the right size: with closures and pushes this took
/// ten times as long unoptimized, and the specs gave up waiting on GitHub's
/// Windows and Mac (23 Dec, run 51219728304).
fn yuv(picture: &Pixmap) -> Yuv {
    let (w, h) = (picture.width() as usize, picture.height() as usize);
    let raw = picture.data();
    let mut out = Yuv {
        y: vec![0; w * h],
        u: vec![0; w * h / 4],
        v: vec![0; w * h / 4],
    };
    let mut at = 0;
    while at < w * h {
        let p = at * 4;
        let bright = luma(raw[p].into(), raw[p + 1].into(), raw[p + 2].into());
        out.y[at] = (16.5 + bright * 219. / 255.) as u8;
        at += 1;
    }
    let mut at = 0;
    let mut row = 0;
    while row + 1 < h {
        let mut p = row * w * 4;
        let end = p + w * 4;
        while p + 4 < end {
            let below = p + w * 4;
            let red = mean(raw[p], raw[p + 4], raw[below], raw[below + 4]);
            let green = mean(raw[p + 1], raw[p + 5], raw[below + 1], raw[below + 5]);
            let blue = mean(raw[p + 2], raw[p + 6], raw[below + 2], raw[below + 6]);
            let bright = luma(red, green, blue);
            out.u[at] = (128.5 + (blue - bright) / 1.8556 * 224. / 255.) as u8;
            out.v[at] = (128.5 + (red - bright) / 1.5748 * 224. / 255.) as u8;
            at += 1;
            p += 8;
        }
        row += 2;
    }
    out
}

fn luma(red: f32, green: f32, blue: f32) -> f32 {
    0.2126 * red + 0.7152 * green + 0.0722 * blue
}

fn mean(a: u8, b: u8, c: u8, d: u8) -> f32 {
    (u32::from(a) + u32::from(b) + u32::from(c) + u32::from(d)) as f32 / 4.
}

/// The encoder's pieces of one frame, without the start codes before them.
fn pieces(encoded: &openh264::encoder::EncodedBitStream<'_>) -> Vec<Vec<u8>> {
    (0..encoded.num_layers())
        .filter_map(|l| encoded.layer(l))
        .flat_map(|layer| {
            (0..layer.nal_count())
                .filter_map(|n| layer.nal_unit(n).map(without_start))
                .collect::<Vec<_>>()
        })
        .collect()
}

fn without_start(piece: &[u8]) -> Vec<u8> {
    let zeros = piece.iter().take_while(|b| **b == 0).count();
    piece.get(zeros + 1..).unwrap_or_default().to_vec()
}

struct Film {
    encoder: Encoder,
    size: (usize, usize),
    writer: Option<Mp4Writer<Cursor<Vec<u8>>>>,
    frames: u64,
}

impl Film {
    fn new(size: (usize, usize)) -> Result<Self, Error> {
        let config = EncoderConfig::new()
            .bitrate(BitRate::from_bps(5_000_000))
            .max_frame_rate(FrameRate::from_hz(FPS as f32))
            .skip_frames(false)
            .usage_type(UsageType::CameraVideoRealTime)
            .complexity(Complexity::High)
            .profile(Profile::High)
            .qp(QpRange::new(12, 30))
            .intra_frame_period(IntraFramePeriod::from_num_frames(FPS * 2))
            .vui(VuiConfig::bt709());
        Ok(Film {
            encoder: Encoder::with_api_config(OpenH264API::from_source(), config)?,
            size,
            writer: None,
            frames: 0,
        })
    }

    fn add(&mut self, frame: &Yuv) -> Result<(), Error> {
        let (w, h) = self.size;
        let source = YUVSlices::new((&frame.y, &frame.u, &frame.v), (w, h), (w, w / 2, w / 2));
        let pieces = pieces(&self.encoder.encode(&source)?);
        let kind = |p: &[u8]| p.first().map_or(0, |b| b & NAL_TYPE);
        if self.writer.is_none() {
            let find = |k: u8| {
                pieces
                    .iter()
                    .find(|p| kind(p) == k)
                    .cloned()
                    .ok_or("the first frame has no settings")
            };
            self.writer = Some(start(self.size, find(SETTINGS)?, find(PICTURE_SETTINGS)?)?);
        }
        let mut bytes = Vec::new();
        let mut whole = false;
        for piece in &pieces {
            if matches!(kind(piece), SETTINGS | PICTURE_SETTINGS) {
                continue;
            }
            whole |= kind(piece) == 5;
            bytes.extend_from_slice(&(piece.len() as u32).to_be_bytes());
            bytes.extend_from_slice(piece);
        }
        let sample = Mp4Sample {
            start_time: self.frames,
            duration: 1,
            rendering_offset: 0,
            is_sync: whole,
            bytes: bytes.into(),
        };
        self.frames += 1;
        if let Some(writer) = self.writer.as_mut() {
            writer.write_sample(1, &sample)?;
        }
        Ok(())
    }

    fn finish(self) -> Result<Vec<u8>, Error> {
        let mut writer = self.writer.ok_or("no frames")?;
        writer.write_end()?;
        Ok(writer.into_writer().into_inner())
    }
}

fn start(
    (width, height): (usize, usize),
    seq_param_set: Vec<u8>,
    pic_param_set: Vec<u8>,
) -> Result<Mp4Writer<Cursor<Vec<u8>>>, Error> {
    let brand = |b: &[u8; 4]| mp4::FourCC { value: *b };
    let mut writer = Mp4Writer::write_start(
        Cursor::new(Vec::new()),
        &Mp4Config {
            major_brand: brand(b"isom"),
            minor_version: 512,
            compatible_brands: vec![
                brand(b"isom"),
                brand(b"iso2"),
                brand(b"avc1"),
                brand(b"mp41"),
            ],
            timescale: 1000,
        },
    )?;
    writer.add_track(&TrackConfig {
        track_type: TrackType::Video,
        timescale: FPS,
        language: "und".to_owned(),
        media_conf: MediaConfig::AvcConfig(AvcConfig {
            width: width as u16,
            height: height as u16,
            seq_param_set,
            pic_param_set,
        }),
    })?;
    Ok(writer)
}

pub(super) fn encode(sheet: Arc<Sheet>, share: &Share) -> Result<Vec<u8>, Error> {
    let artist = ShareArtist::new(sheet, share.clone(), SCALE);
    let first = artist.frame(0.);
    let mut film = Film::new((first.width() as usize, first.height() as usize))?;
    let count = (share.length * FPS as f32) as usize;
    // Half the cores: the app carries on meanwhile. A few frames each at a
    // time, as all of them at once would be most of a gigabyte.
    let threads = std::thread::available_parallelism().map_or(2, |n| (n.get() / 2).max(1));
    for from in (0..count).step_by(threads) {
        let drawn: Vec<_> = std::thread::scope(|scope| {
            let drawing: Vec<_> = (from..count.min(from + threads))
                .map(|i| {
                    let artist = &artist;
                    scope.spawn(move || yuv(&artist.frame(i as f32 / FPS as f32)))
                })
                .collect();
            drawing.into_iter().map(|d| d.join()).collect()
        });
        for frame in drawn {
            film.add(&frame.map_err(|_| "a frame couldn't be drawn")?)?;
        }
    }
    film.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_are_as_hd_video_has_them() {
        let of = |rgb: [u8; 3]| {
            let [r, g, b] = rgb;
            let mut picture = Pixmap::new(2, 2).unwrap();
            picture.fill(resvg::tiny_skia::Color::from_rgba8(r, g, b, 255));
            let all = yuv(&picture);
            (all.y[0], all.u[0], all.v[0])
        };
        assert_eq!(of([0, 0, 0]), (16, 128, 128));
        assert_eq!(of([255, 255, 255]), (235, 128, 128));
        assert_eq!(of([255, 0, 0]), (63, 102, 240));
    }

    #[test]
    fn start_codes_go() {
        assert_eq!(without_start(&[0, 0, 0, 1, 0x67, 9]), vec![0x67, 9]);
        assert_eq!(without_start(&[0, 0, 1, 0x68]), vec![0x68]);
        assert!(without_start(&[]).is_empty());
    }

    #[test]
    fn it_plays_the_whole_thing_in_a_few_megabytes() {
        let sheet = Arc::new(Sheet::read().unwrap());
        let share = Share::new(&[0, 6, 7, 1, 8, 11, 9, 4, 13, 10, 2], 5000);
        let bytes = encode(sheet, &share).unwrap();
        assert!(bytes.len() < 8_000_000, "{}", bytes.len());
        if let Ok(dir) = std::env::var("THREADBEAR_QUILT_SHOTS") {
            std::fs::write(std::path::Path::new(&dir).join("share.mp4"), &bytes).unwrap();
        }
        let size = bytes.len() as u64;
        let read = mp4::Mp4Reader::read_header(Cursor::new(bytes), size).unwrap();
        let track = &read.tracks()[&1];
        assert_eq!((track.width(), track.height()), (1280, 720));
        assert_eq!(track.sample_count(), (share.length * FPS as f32) as u32);
        assert!((read.duration().as_secs_f32() - share.length).abs() < 0.1);
    }
}
