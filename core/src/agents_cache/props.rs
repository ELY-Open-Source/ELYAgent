use std::collections::BTreeMap;
use std::path::PathBuf;

use proptest::collection::vec;
use proptest::prelude::*;
use proptest::sample::{Index, select};

use super::catalog::CATALOG_CACHE_FILE;
use super::*;
use crate::acp::{Caps, Choice};
use crate::agents::{Catalog, Decl, Found, Params};

const IDS: [&str; 2] = ["a", "b"];
const MODELS: [&str; 3] = ["m1", "m2", "m3"];

fn config(cases: u32) -> ProptestConfig {
    ProptestConfig { cases, failure_persistence: None, ..ProptestConfig::default() }
}

/// Agent `a` offers a model option; agent `b` offers only thought levels, as agents without a model option do.
fn decl(id: usize, d: usize) -> Decl {
    let name = IDS[id];
    Decl { id: name.into(), name: name.into(), detect: name.into(), command: vec![name.into(), format!("acp-{d}")], main: Params::default(), worker: Params::default() }
}

/// Found 0 and 1 are two versions at one path, found 2 is another path.
fn found(id: usize, f: usize) -> Found {
    let dir = if f == 2 { "/opt" } else { "/bin" };
    Found { id: IDS[id].into(), path: PathBuf::from(format!("{dir}/{}", IDS[id])), version: Ok(format!("{}", f % 2 + 1)) }
}

fn choice(id: &str) -> Choice {
    Choice { id: id.into(), name: id.to_uppercase() }
}

/// Which declaration and installed CLI a write or read is for.
type Key = (usize, usize);

/// Mostly one key, so writes for the same declaration and CLI meet often.
fn key() -> impl Strategy<Value = Key> {
    prop_oneof![3 => Just((0, 0)), 2 => (0..2usize, 0..3usize)]
}

fn catalog(id: usize) -> BoxedStrategy<Catalog> {
    let levels = vec(select(vec!["low", "high", "max"]), 0..3).prop_map(|l| l.into_iter().map(choice).collect::<Vec<_>>());
    if id == 1 {
        return levels.prop_map(|levels| Catalog { models: Vec::new(), current: None, levels }).boxed();
    }
    (vec(select(MODELS.to_vec()), 1..3), select(MODELS.to_vec()), levels)
        .prop_map(|(models, current, levels)| Catalog { models: models.into_iter().map(choice).collect(), current: Some(current.into()), levels })
        .boxed()
}

fn caps() -> impl Strategy<Value = Caps> {
    (any::<bool>(), any::<bool>(), vec(select(vec!["plan", "auto"]), 0..2)).prop_map(|(resume, fork, modes)| Caps { resume, fork, modes: modes.into_iter().map(choice).collect(), ..Caps::default() })
}

fn opening() -> impl Strategy<Value = Opening> {
    prop_oneof![Just(Opening::Opened), Just(Opening::NeedsLogin), Just(Opening::Failed)]
}

/// A write whose generation is taken when it starts and which lands later.
#[derive(Debug, Clone)]
enum Write {
    /// A catalog probe: an opened session stores its catalog and then its capabilities under one generation.
    Probe(usize, Key, Result<Catalog, Opening>, Caps),
    /// Capabilities alone, as a self-check or a live session stores them.
    Caps(usize, Key, Caps, Opening),
}

#[derive(Debug, Clone)]
enum Step {
    Start(Write),
    Land(Index),
    Remove(usize),
    /// A prompt that asked for a login, marked at once with a new generation.
    Mark(usize, Key),
}

fn write() -> impl Strategy<Value = Write> {
    let probe = |id: usize| {
        let outcome = prop_oneof![3 => catalog(id).prop_map(Ok), 1 => prop_oneof![Just(Opening::NeedsLogin), Just(Opening::Failed)].prop_map(Err)];
        (key(), outcome, caps()).prop_map(move |(k, o, c)| Write::Probe(id, k, o, c))
    };
    prop_oneof![
        3 => probe(0),
        2 => probe(1),
        2 => (0..2usize, key(), caps(), opening()).prop_map(|(id, k, c, o)| Write::Caps(id, k, c, o)),
    ]
}

fn step() -> impl Strategy<Value = Step> {
    prop_oneof![
        5 => write().prop_map(Step::Start),
        4 => any::<Index>().prop_map(Step::Land),
        1 => (0..2usize).prop_map(Step::Remove),
        1 => (0..2usize, key()).prop_map(|(id, k)| Step::Mark(id, k)),
    ]
}

/// The cache of one agent as I29 states it.
#[derive(Debug, Default)]
struct Model {
    removed: u64,
    /// The accepted catalog write with the largest generation: its generation, key, models and current model.
    entry: Option<(u64, Key, Vec<Choice>, Option<String>)>,
    /// Thought levels per model id for the entry's key, each from the newest write naming that model.
    levels: BTreeMap<String, (u64, Vec<Choice>)>,
    /// Generation, key, capabilities and login mark of the newest handshake.
    caps: Option<(u64, Key, Caps, bool)>,
}

impl Model {
    fn catalog(&mut self, seq: u64, k: Key, cat: &Catalog) {
        if seq < self.removed {
            return;
        }
        match &mut self.entry {
            Some((s, ek, models, current)) if *ek == k => {
                if *s <= seq {
                    (*s, *models, *current) = (seq, cat.models.clone(), cat.current.clone());
                }
                let model = level_key(cat.current.as_deref().or(current.as_deref())).to_owned();
                if self.levels.get(&model).is_none_or(|(l, _)| *l <= seq) {
                    self.levels.insert(model, (seq, cat.levels.clone()));
                }
            }
            Some((s, ..)) if *s > seq => {}
            _ => {
                self.entry = Some((seq, k, cat.models.clone(), cat.current.clone()));
                self.levels = BTreeMap::from([(level_key(cat.current.as_deref()).to_owned(), (seq, cat.levels.clone()))]);
            }
        }
    }

    fn caps(&mut self, seq: u64, k: Key, mut caps: Caps, opening: Opening) {
        if seq < self.removed || self.caps.as_ref().is_some_and(|(s, ..)| *s > seq) {
            return;
        }
        let prev = self.caps.as_ref().filter(|(_, pk, ..)| *pk == k);
        if opening != Opening::Opened && let Some((_, _, p, _)) = prev {
            caps.modes = p.modes.clone();
        }
        let login = match opening {
            Opening::Opened => false,
            Opening::NeedsLogin => true,
            Opening::Failed => prev.is_some_and(|(.., l)| *l),
        };
        self.caps = Some((seq, k, caps, login));
    }

    fn mark(&mut self, seq: u64, k: Key) {
        if let Some((s, ck, _, login)) = &mut self.caps
            && *ck == k
            && *s < seq
        {
            (*s, *login) = (seq, true);
        }
    }

    fn get(&self, k: Key) -> Option<Catalog> {
        let (_, _, models, current) = self.entry.as_ref().filter(|(_, ek, ..)| *ek == k)?;
        let levels = self.levels.get(level_key(current.as_deref())).map(|(_, l)| l.clone()).unwrap_or_default();
        Some(Catalog { models: models.clone(), current: current.clone(), levels })
    }

    /// The catalog lent to an upgraded CLI at the same path, never its capabilities.
    fn stale(&self, k: Key) -> Option<(Catalog, bool)> {
        let (_, (d, f), ..) = self.entry.as_ref()?;
        if *d != k.0 || (*f == 2) != (k.1 == 2) {
            return None;
        }
        self.get((*d, *f)).map(|c| (c, *f == k.1))
    }
}

/// Lands one write in the cache and in the model of its agent.
fn land(cache: &CatalogCache, models: &mut [Model; 2], seq: u64, w: Write) {
    match w {
        Write::Probe(id, (d, f), outcome, caps) => {
            let opening = match &outcome {
                Ok(cat) => {
                    cache.store_catalog(decl(id, d), found(id, f), cat, seq, seq);
                    models[id].catalog(seq, (d, f), cat);
                    Opening::Opened
                }
                Err(o) => *o,
            };
            cache.store_caps(&decl(id, d), &found(id, f), caps.clone(), opening, seq, seq);
            models[id].caps(seq, (d, f), caps, opening);
        }
        Write::Caps(id, (d, f), caps, opening) => {
            cache.store_caps(&decl(id, d), &found(id, f), caps.clone(), opening, seq, seq);
            models[id].caps(seq, (d, f), caps, opening);
        }
    }
}

/// Checks every read of the cache against the model.
fn agree(cache: &CatalogCache, models: &[Model; 2], what: &str) -> Result<(), TestCaseError> {
    for (id, m) in models.iter().enumerate() {
        for d in 0..2 {
            for f in 0..3 {
                let (decl, found) = (decl(id, d), found(id, f));
                let caps = m.caps.as_ref().filter(|(_, k, ..)| *k == (d, f));
                prop_assert_eq!(cache.get(&decl, &found), m.get((d, f)), "{} get {} {} {}", what, id, d, f);
                prop_assert_eq!(cache.get_with_stale(&decl, &found), m.stale((d, f)), "{} stale {} {} {}", what, id, d, f);
                prop_assert_eq!(cache.models_with_stale(&decl, &found), m.stale((d, f)).map(|(c, _)| c.models), "{} stale models", what);
                prop_assert_eq!(cache.caps(&decl, &found), caps.map(|(_, _, c, _)| c.clone()), "{} caps {} {} {}", what, id, d, f);
                prop_assert_eq!(cache.login(&decl, &found), caps.is_some_and(|(.., l)| *l), "{} login {} {} {}", what, id, d, f);
                for model in MODELS.into_iter().chain([""]) {
                    let want = m.get((d, f)).and(m.levels.get(model).map(|(_, l)| l.clone()));
                    prop_assert_eq!(cache.levels_for(&decl, &found, model), want, "{} levels of {} for {} {} {}", what, model, id, d, f);
                }
            }
        }
    }
    Ok(())
}

proptest! {
    #![proptest_config(config(128))]

    /// I29: for any start and landing order of probes, capability writes, login marks and removals, each read equals the max-generation model, and the saved file reads back the same.
    #[test]
    fn i29_any_landing_order_gives_the_newest_write_and_saves_it(steps in vec(step(), 1..40), rest in vec(any::<Index>(), 40)) {
        static CASE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let dir = crate::repo_tmp(&format!("prop-catalog-{}", CASE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)));
        let cache = CatalogCache::load(&dir);
        let mut models: [Model; 2] = Default::default();
        let mut pending: Vec<(u64, Write)> = Vec::new();
        let mut next = 1;
        for (i, s) in steps.into_iter().enumerate() {
            match s {
                Step::Start(w) => {
                    prop_assert_eq!(cache.next_generation(), next);
                    pending.push((next, w));
                    next += 1;
                }
                Step::Land(i) if !pending.is_empty() => {
                    let (seq, w) = pending.remove(i.index(pending.len()));
                    land(&cache, &mut models, seq, w);
                }
                Step::Land(_) => {}
                Step::Remove(id) => {
                    cache.remove(IDS[id]);
                    models[id] = Model { removed: next, ..Model::default() };
                    next += 1;
                }
                Step::Mark(id, (d, f)) => {
                    let seq = cache.next_generation();
                    prop_assert_eq!(seq, next);
                    next += 1;
                    cache.mark_login(&decl(id, d), &found(id, f), seq);
                    models[id].mark(seq, (d, f));
                }
            }
            agree(&cache, &models, &format!("step {i}"))?;
        }
        for i in rest {
            if pending.is_empty() {
                break;
            }
            let (seq, w) = pending.remove(i.index(pending.len()));
            land(&cache, &mut models, seq, w);
        }
        agree(&cache, &models, "landed")?;
        #[cfg(unix)]
        match std::fs::metadata(dir.join(CATALOG_CACHE_FILE)) {
            Ok(meta) => prop_assert_eq!(std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o777, 0o600),
            Err(e) => prop_assert_eq!(e.kind(), std::io::ErrorKind::NotFound),
        }
        let leftovers: Vec<_> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name()).filter(|n| *n != CATALOG_CACHE_FILE).collect();
        prop_assert!(leftovers.is_empty(), "temporary files left: {:?}", leftovers);
        let reloaded = CatalogCache::load(&dir);
        std::fs::remove_dir_all(&dir).unwrap();
        agree(&reloaded, &models, "reloaded")?;
    }
}
