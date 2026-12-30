//! Deterministic throwaway test producer for this private chain only.
use super::*;
use k256::ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey};
use psibase::{Claim, MethodNumber, TimePointSec};
use psinode_native::block_context::StatedGas;
use psinode_native::prover::Prover;

fn account(name: &str) -> AccountNumber {
    name.parse().unwrap()
}

static VERIFIER: std::sync::OnceLock<Checksum256> = std::sync::OnceLock::new();
struct Keys(SigningKey);
impl Keys {
    fn spki(key: &SigningKey) -> Vec<u8> {
        let mut spki = vec![
            0x30, 0x36, 0x30, 0x10, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06,
            0x05, 0x2b, 0x81, 0x04, 0x00, 0x0a, 0x03, 0x22, 0x00,
        ];
        spki.extend_from_slice(key.verifying_key().to_encoded_point(true).as_bytes());
        spki
    }
    fn claim(key: &SigningKey) -> Claim {
        Claim {
            verifier: *VERIFIER.get().expect("installed checker"),
            rawData: Self::spki(key).into(),
        }
    }
}
impl Prover for Keys {
    fn prove(&self, data: &[u8], claim: &Claim) -> psinode_native::Result<Vec<u8>> {
        if Self::claim(&self.0) != *claim {
            return Err(psinode_native::Error::msg("no test producer for claim"));
        }
        let key = &self.0;
        let sig: Signature = key.sign_prehash(&psibase::sha256(data)).unwrap();
        Ok(sig.normalize_s().unwrap_or(sig).to_bytes().to_vec())
    }
}

fn action(sender: &str, service: &str, method: &str, raw: Vec<u8>) -> Action {
    Action {
        sender: account(sender),
        service: account(service),
        method: MethodNumber::from(method),
        rawData: raw,
    }
}

fn authorized(height: u32, head: Checksum256, key: &SigningKey) -> SignedTransaction {
    use psibase::claim_gas::{budget, DEFAULT_PAIR};

    let claim = Keys::claim(key);
    let actions = vec![action(
        "prod",
        "accounts",
        "getAccount",
        psio::to_pssz(&(account("prod"),)),
    )];
    let mut transaction = signed(Transaction {
        tapos: Tapos {
            expiration: TimePointSec::from_ticks(i64::from(height + 3)),
            refBlockIndex: psibase::recent_block_slots(height - 1).0,
            claimBudget: budget(DEFAULT_PAIR, &[150_000_000]).unwrap(),
            ..Default::default()
        },
        actions,
        claims: vec![claim],
    });
    let digest = psibase::signed_hash(&head, &psibase::sha256(transaction.transaction.bytes()));
    let signature: Signature = key.sign_prehash(&digest).unwrap();
    transaction.proofs.push(
        signature
            .normalize_s()
            .unwrap_or(signature)
            .to_bytes()
            .to_vec(),
    );
    transaction
}

fn boot(keys: &Keys, full: bool) -> Vec<Vec<SignedTransaction>> {
    use psibase::{
        AccountName, AnyPublicKey, DirectoryRegistry, EssentialServices, PackageRegistry,
        ProducerAccount,
    };
    use std::task::{Context, Poll, Waker};

    let key = Some(AnyPublicKey::from_spki(Keys::spki(&keys.0)).unwrap());
    let essential = EssentialServices::with_key(&key);
    let regs = DirectoryRegistry::new(verified_packages());
    let names = (if full {
        "ProdDefault VerifyK1"
    } else {
        "Producers SetCode TransactService VerifyK1 Packages AuthDelegate"
    })
    .split_whitespace()
    .map(String::from)
    .collect::<Vec<_>>();
    let mut resolve = regs.resolve(&names, false, &essential);
    let Poll::Ready(packages) = resolve
        .as_mut()
        .poll(&mut Context::from_waker(Waker::noop()))
    else {
        panic!("DirectoryRegistry must not use the network")
    };
    let mut packages = packages.unwrap();
    for p in &packages {
        println!("package {}", p.name());
    }
    let (init, groups) = psibase::create_boot_transactions_as(
        &key,
        ProducerAccount::of_key(&key),
        "prod".parse::<AccountName>().unwrap(),
        full,
        TimePointSec::from_ticks(600),
        &mut packages,
        &essential,
        11,
    )
    .unwrap();
    // Bind authorization to the exact Brotli stream installed by the
    // package resolver. CodeByHashRow::of_module uses another encoding.
    let check = packages
        .iter_mut()
        .find_map(|p| {
            p.stored_code_hash(key.as_ref().unwrap().key.service)
                .unwrap()
        })
        .unwrap();
    VERIFIER.set(check).unwrap();
    let mut blocks = vec![init];
    for (label, txs, _) in groups {
        println!("group {label}: {} tx", txs.len());
        for tx in txs {
            blocks.push(vec![tx]);
        }
    }
    println!(
        "Boot blocks {} ({} bytes)",
        blocks.len(),
        psio::to_pssz(&blocks).len()
    );
    blocks
}
pub(crate) fn produce(producer: &mut Node) -> (Vec<SignedBlock>, Vec<(String, usize)>) {
    let keys = Rc::new(Keys(SigningKey::from_slice(&[41; 32]).unwrap()));
    let mut blocks = Vec::new();
    let mut states = Vec::new();
    let mode = std::env::var("CORPUS_KIND").unwrap();
    let boot = boot(&keys, matches!(mode.as_str(), "full" | "full-fresh"));
    let witness = mode == "full";
    if witness {
        assert_eq!(
            boot.len(),
            25,
            "the recorded tail requires the original full boot"
        );
    }
    let limit = if mode == "long" {
        96
    } else {
        16usize.max(boot.len() + 6)
    };
    assert!(limit >= boot.len() + 6);
    let boot_count = boot.len();
    for (i, txs) in boot
        .into_iter()
        .map(Some)
        .chain(std::iter::repeat(None))
        .take(if witness { boot_count } else { limit })
        .enumerate()
    {
        let height = (2 + i) as u32;
        if height == 3 {
            producer.db.set_prover(keys.clone());
        }
        producer
            .db
            .start_block(
                BlockTime::from_ticks(height - 1),
                account("prod"),
                1,
                (height - 1).max(2),
            )
            .unwrap();
        let txs = txs.unwrap_or_else(|| vec![authorized(height, producer.head(), &keys.0)]);
        println!(
            "Starting {height}, {} tx, {} bytes",
            txs.len(),
            psio::to_pssz(&txs).len()
        );
        let bc = producer.db.get_block_context().unwrap().clone();
        for (idx, tx) in txs.into_iter().enumerate() {
            if !tx.proofs.is_empty() {
                let (_, checked) = bc.verify_proofs(
                    tx.transaction.bytes(),
                    &tx.proofs,
                    None,
                    None,
                    &[],
                    StatedGas::Held,
                );
                bc.proofs_checked(checked.unwrap());
            }
            let (trace, result) = bc.push_transaction(tx, height != 2 || idx != 0, true);
            result.unwrap_or_else(|e| {
                panic!(
                    "producer {height}:{idx}: {e}; {}",
                    trace.error.clone().unwrap_or_default()
                )
            });
        }
        let state = producer.db.finish_block().expect("produced");
        let stored = producer.db.get(state.block_id()).unwrap().unwrap();
        let block = (*stored.block).clone();
        assert_eq!(block.block.header.blockNum, height);
        if height > 2 {
            assert_eq!(block.signature.len(), 64);
        }

        blocks.push(block);
        states.push(digest(producer.state()));
        println!("Produced {height}: {} rows", states.last().unwrap().1);
    }
    if witness {
        // Billing records the producer's subjective CPU measurement. Re-use
        // the six original signed blocks as inputs *after* the reproducible
        // boot. The validator authenticates every block and produces its
        // own state, traces and deltas. No clock is mocked or overwritten.
        for raw in [
            include_bytes!("witness/00000027.pssz").as_slice(),
            include_bytes!("witness/00000028.pssz").as_slice(),
            include_bytes!("witness/00000029.pssz").as_slice(),
            include_bytes!("witness/00000030.pssz").as_slice(),
            include_bytes!("witness/00000031.pssz").as_slice(),
            include_bytes!("witness/00000032.pssz").as_slice(),
        ] {
            let block: SignedBlock = psio::from_pssz(raw).unwrap();
            assert_eq!(psio::to_pssz(&block), raw);
            assert_eq!(block.block.header.previous, producer.head());
            assert_eq!(block.block.header.blockNum, blocks.len() as u32 + 2);
            producer.db.insert_block(block.clone()).unwrap();
            producer.db.async_switch_fork(&mut |_, _| Ok(())).unwrap();
            assert_eq!(producer.head(), id_of(&block));
            println!("Accepted signed witness #{}", block.block.header.blockNum);
            blocks.push(block);
            states.push(digest(producer.state()));
        }
        assert_eq!(
            hex(&producer.head()),
            "0000002009d35b3eba08046c0da422145e3ea64568a0520fbe8dc46fe587da89"
        );
    }
    (blocks, states)
}

// Stage only the checked bytes. The resolver receives a private snapshot,
// and never opens the caller's package directory a second time.
fn verified_packages() -> std::path::PathBuf {
    let source = std::path::PathBuf::from(std::env::var_os("PACKAGES").unwrap());
    let index = fs::read(source.join("index.json")).unwrap();
    assert_eq!(
        hex(&psibase::sha256(&index)),
        std::env::var("INDEX_SHA256").unwrap(),
        "wrong package inventory"
    );
    let stage = std::env::temp_dir().join("verified-registry");
    fs::create_dir(&stage).unwrap();
    let entries: Vec<serde_json::Value> = serde_json::from_slice(&index).unwrap();
    for row in &entries {
        let name = row["file"].as_str().unwrap();
        assert!(
            name.ends_with(".psi")
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        );
        let src = source.join(name);
        assert!(
            src.symlink_metadata().unwrap().is_file(),
            "expected a regular package"
        );
        let bytes = fs::read(src).unwrap();
        assert_eq!(
            hex(&psibase::sha256(&bytes)),
            row["sha256"].as_str().unwrap(),
            "wrong package {name}"
        );
        let dst = stage.join(name);
        assert!(!dst.exists(), "duplicate filename");
        fs::write(dst, bytes).unwrap();
    }
    fs::write(stage.join("index.json"), index).unwrap();
    println!("Verified {} indexed package files", entries.len());
    stage
}
