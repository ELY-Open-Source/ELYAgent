//! The app's fonts and how each platform gets them. IBM Plex Sans SC carries a line gap of a whole em, which CoreText adds to a set line height, so the lines of a text stood 13 pt too far apart; Apple platforms get the shipped files with that gap set to 0 as the app starts (NSH registers that copy from the temporary folder), as a changed file could not be shipped under the font's reserved name. iOS also gets it taller: its text areas take no line height, so theirs is the font's.
use nsh_core::element::{AssetFile, Registry};
use nsh_core::platform::Os;
use std::sync::LazyLock;

/// The shipped files, Plex apart from the rest.
static FILES: LazyLock<(Vec<AssetFile>, Vec<AssetFile>)> = LazyLock::new(|| nsh_core::element::assets!().iter().partition(|f| f.uri.contains("/IBMPlexSansSC-") && f.uri.ends_with(".otf")));

/// Ships the files, and on Apple platforms registers Plex before the first render.
pub fn register(registry: &mut Registry) {
    registry.assets(&FILES.1);
    registry.assets_for(&[Os::Android, Os::Windows, Os::Linux, Os::Web], &FILES.0);
    #[cfg(target_vendor = "apple")]
    registry.setup(|| {
        for (name, font) in PLEX {
            let answer = without_line_gap(font, TALLER).map(nsh_core::element::register_font);
            nsh_core::element::spawn(async move {
                let done = match answer {
                    Ok(answer) => answer.await,
                    Err(e) => Err(e),
                };
                if let Err(e) = done {
                    eprintln!("ely-app: {name} not registered: {e}");
                }
            });
        }
    });
}

#[cfg(any(target_vendor = "apple", test))]
const PLEX: [(&str, &[u8]); 3] = [
    ("IBMPlexSansSC-Regular", include_bytes!("../assets/fonts/IBMPlexSansSC-Regular.otf")),
    ("IBMPlexSansSC-Medium", include_bytes!("../assets/fonts/IBMPlexSansSC-Medium.otf")),
    ("IBMPlexSansSC-Bold", include_bytes!("../assets/fonts/IBMPlexSansSC-Bold.otf")),
];

/// Added on iOS both above and below, in thousandths of an em: 1.5 em is the phone's body line (16/24), and as much on either side leaves text with a line height where it was.
#[cfg(any(target_os = "ios", test))]
const PHONE: i16 = 250;
#[cfg(target_os = "ios")]
const TALLER: i16 = PHONE;
#[cfg(all(target_vendor = "apple", not(target_os = "ios")))]
const TALLER: i16 = 0;

/// `font`, an OpenType file, with the line gaps of its `hhea` and `OS/2` tables 0, their ascent and descent each `taller` font units more, and all else as it was; CoreText does not check the tables' checksums.
#[cfg(any(target_vendor = "apple", test))]
fn without_line_gap(font: &[u8], taller: i16) -> Result<Vec<u8>, String> {
    let mut out = font.to_vec();
    for (tag, ascent) in [(b"hhea", 4), (b"OS/2", 68)] {
        let at = table(font, tag).ok_or_else(|| format!("no {} table", String::from_utf8_lossy(tag)))? + ascent;
        let metrics = out.get_mut(at..at + 6).ok_or("a table past the end")?;
        for (i, more) in [(0, taller), (2, -taller)] {
            let was = i16::from_be_bytes([metrics[i], metrics[i + 1]]);
            metrics[i..i + 2].copy_from_slice(&(was + more).to_be_bytes());
        }
        metrics[4..].fill(0);
    }
    Ok(out)
}

/// Where table `tag` starts, by the file's table directory.
#[cfg(any(target_vendor = "apple", test))]
fn table(font: &[u8], tag: &[u8; 4]) -> Option<usize> {
    let count = u16::from_be_bytes(font.get(4..6)?.try_into().ok()?);
    let record = (0..usize::from(count)).find_map(|i| font.get(12 + i * 16..28 + i * 16).filter(|r| r.starts_with(tag)))?;
    usize::try_from(u32::from_be_bytes(record[8..12].try_into().ok()?)).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plex_loses_its_line_gap_and_nothing_else() {
        for (name, font) in PLEX {
            let at = |tag, gap| table(font, tag).unwrap() + gap;
            let gaps = [at(b"hhea", 8), at(b"OS/2", 72)];
            assert_eq!(gaps.map(|i| i16::from_be_bytes([font[i], font[i + 1]])), [1000, 1000], "{name}");
            let mut want = font.to_vec();
            gaps.into_iter().for_each(|i| want[i..i + 2].fill(0));
            assert!(without_line_gap(font, 0).unwrap() == want, "{name}");
        }
        assert!(without_line_gap(b"OTTO", 0).is_err() && without_line_gap(&PLEX[0].1[..200], 0).is_err());
    }

    #[test]
    fn on_ios_plex_is_a_body_line_tall_about_the_same_middle_and_holds_its_lowest_glyph() {
        for (name, font) in PLEX {
            let read = |font: &[u8], tag, at| table(font, tag).map(|t| i32::from(i16::from_be_bytes([font[t + at], font[t + at + 1]]))).unwrap();
            let taller = without_line_gap(font, PHONE).unwrap();
            assert_eq!(read(font, b"head", 18), 1000, "{name}");
            for (tag, at) in [(b"hhea", 4), (b"OS/2", 68)] {
                let [up, down] = [at, at + 2].map(|i| read(&taller, tag, i));
                assert_eq!((up - down, up + down), (1500, read(font, tag, at) + read(font, tag, at + 2)), "{name}");
                assert!(down <= read(font, b"head", 38), "{name}");
            }
        }
    }

    #[test]
    fn plex_is_told_apart_from_the_other_files() {
        let names = |files: &[AssetFile]| files.iter().map(|f| f.uri.rsplit('/').next().unwrap().to_owned()).collect::<Vec<_>>();
        let mut plex = names(&FILES.0);
        plex.sort();
        assert_eq!(plex, ["IBMPlexSansSC-Bold.otf", "IBMPlexSansSC-Medium.otf", "IBMPlexSansSC-Regular.otf"]);
        assert!(names(&FILES.1).iter().any(|n| n == "MapleMono-NF-CN-Regular.ttf"));
    }
}
