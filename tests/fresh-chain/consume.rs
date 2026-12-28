// Isolated, fresh-chain admission probe. Only synthetic keys from the local test directory.
use p256::ecdsa::{signature::hazmat::PrehashSigner, Signature, SigningKey};
use psibase::{
    sha256, AccountNumber, Action, ActionFormatter, Claim, NullSchemaFetcher, ReplayMode,
    SchemaMap, SignedTransaction, SignsFor, TraceFormat,
};
use std::fs;
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = std::env::args().collect();
    if args[1] == "files-id" {
        use std::io::Write;
        let module = fs::read(&args[2])?;
        let id = psibase::code_id(&psibase::app_deploy::deployed_code_hash(&module));
        std::io::stdout().write_all(&id)?;
        return Ok(());
    }
    let holder = SigningKey::from_slice(&fs::read("keys/holder")?).expect("test key");
    let public = holder.verifying_key().to_encoded_point(true);
    let key_hash = sha256(public.as_bytes());
    if args[1] == "binding" {
        println!("{}", psio::to_hex(&key_hash));
        return Ok(());
    }
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?
        .block_on(async {
            let endpoint: reqwest::Url = args[1].parse()?;
            assert!(endpoint.domain().unwrap().ends_with(".localhost"));
            let client = reqwest::Client::builder()
                .no_proxy()
                .unix_socket(std::env::current_dir()?.join("s"))
                .build()?;
            if args[2] == "query" {
                use psibase::{login_action, login_at_head, Tapos, TimePointSec, Transaction};
                use std::io::{Read, Write};
                let who = args[3].as_str();
                assert!(matches!(who, "alice" | "buyer" | "other" | "door"));
                let root = endpoint.domain().unwrap();
                let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)?;
                let actions = vec![login_action(
                    who.parse().unwrap(),
                    "tickets".parse().unwrap(),
                    root,
                    now.subsec_nanos(),
                )];
                let scope = SignsFor::of_actions(&actions, &[]).with_key_of();
                let tx = Transaction {
                    tapos: Tapos {
                        expiration: TimePointSec::from_ticks((now.as_secs() + 15) as _),
                        flags: Tapos::DO_NOT_BROADCAST_FLAG,
                        ..Default::default()
                    },
                    actions,
                    claims: vec![],
                };
                let keys = vec![format!("keys/{who}").parse()?];
                let login: std::collections::HashMap<String, String> =
                    login_at_head(&endpoint, &client, &keys, &scope, tx, |raw| {
                        psibase::as_json(
                            client
                                .post(format!("http://transact.{root}/login"))
                                .header("Content-Type", "application/octet-stream")
                                .header("Accept", "application/json")
                                .body(raw),
                        )
                    })
                    .await?;
                let mut data = Vec::new();
                std::io::stdin().read_to_end(&mut data)?;
                let reply = client
                    .post(format!("http://tickets.{root}/pql"))
                    .header("Content-Type", "application/octet-stream")
                    .bearer_auth(login.get("access_token").unwrap())
                    .body(data)
                    .send()
                    .await?
                    .error_for_status()?;
                std::io::stdout().write_all(&reply.bytes().await?)?;
                return Ok::<(), Box<dyn std::error::Error>>(());
            }
            let n: u64 = args[2].parse()?;
            let id: u32 = args[3].parse()?;
            let scan: u64 = args[4].parse()?;
            let issued: u32 = args[5].parse()?;
            let altered = args.get(6).map(String::as_str).unwrap_or("");
            let mut context = fs::read("context")?;
            if altered == "stale" {
                context = fs::read("old-context")?;
            }
            assert_eq!(context.len(), 32);
            let signed_time = if altered == "time" {
                issued - 1
            } else {
                issued
            };
            let digest = sha256(
                &[
                    b"tickets/admit/v1".as_slice(),
                    context.as_slice(),
                    &signed_time.to_le_bytes(),
                ]
                .concat(),
            );
            let sig: Signature = holder.sign_prehash(&digest).unwrap();
            let sig = sig.normalize_s().unwrap_or(sig);
            let mut proof = public.as_bytes().to_vec();
            proof.extend_from_slice(&sig.to_bytes());
            if altered == "invalid" {
                proof[64] ^= 1;
            }
            let verifier = u64::from_le_bytes(fs::read("code-id")?.try_into().unwrap());
            let claim = Claim {
                service: AccountNumber::new(verifier),
                rawData: [key_hash, digest].concat(),
            };
            let actions = vec![Action {
                sender: "door".parse().unwrap(),
                service: "tickets".parse().unwrap(),
                method: "consume".into(),
                rawData: psio::to_pssz(&(n, id, issued, scan)),
            }];
            let key = psibase::load_private_key("keys/door")?;
            let keys = vec!["keys/door".parse()?];
            let scope = SignsFor::of_actions(&actions, &[]).with_key_of();
            let fmt = ActionFormatter::with_schemas(SchemaMap::new(), NullSchemaFetcher);
            psibase::push_at_head(
                &endpoint,
                &client,
                &keys,
                &scope,
                |head, checked| {
                    assert_eq!(checked.len(), 1);
                    let mut tx = head.transaction(ReplayMode::Hash, actions.clone());
                    tx.claims = vec![checked[0].claim(), claim.clone()];
                    tx.tapos.claimBudget = head
                        .signature_budget(tx.claims.len())
                        .expect("claim budget");
                    let raw = psio::to_pssz(&tx);
                    let payload = psibase::signed_hash_preimage(&head.refBlockId, &sha256(&raw));
                    let signature = key.sign(&payload);
                    Ok(SignedTransaction {
                        transaction: psio::pssz::Nested::unchecked(raw),
                        proofs: vec![signature.into(), proof.clone().into()],
                        subjectiveData: None,
                    })
                },
                false,
                TraceFormat::Stack,
                false,
                None,
                &fmt,
            )
            .await?;
            Ok::<(), Box<dyn std::error::Error>>(())
        })
}
