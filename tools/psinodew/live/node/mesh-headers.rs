//! Native diagnostics for producer and commit signatures in a private test mesh.
//! This checks signatures against the five known local public keys. The client
//! must independently enforce the producer set, thresholds and change rules.
use psibase::{BlockSignatureInfo, Claim, SignedBlock};
use psinode_net::{signature_preimage, BlockConfirm, CommitMessage, ProducerConfirm};
use psinode_prover::{NativeEcdsaVerifier, ProofVerifier};
use std::collections::BTreeMap;
use std::io::{self, Read};

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn main() {
    let mut bytes = Vec::new();
    io::stdin().read_to_end(&mut bytes).unwrap();
    let mut rest = &bytes[..];
    let mut ids = BTreeMap::new();
    let mut claims = BTreeMap::<String, Claim>::new();
    let mut first = 2;
    while !rest.is_empty() {
        let length = u32::from_le_bytes(rest[..4].try_into().unwrap()) as usize;
        let (one, after) = rest[4..].split_at(length);
        rest = after;
        let signed: SignedBlock = psio::from_pssz(one).unwrap();
        assert_eq!(psio::to_pssz(&signed), one);
        let h = &signed.block.header;
        let id = psibase::block_id(h);
        let n = h.blockNum;
        assert_eq!(n, first);
        first += 1;
        if n > 2 {
            assert_eq!(h.previous, ids[&(n - 1)]);
            let claim = &claims[&h.producer.to_string()];
            NativeEcdsaVerifier
                .exec_verify_proof(
                    &psibase::sha256(&BlockSignatureInfo::new(&id).data),
                    claim,
                    &signed.signature,
                )
                .unwrap();
        }
        ids.insert(n, id);
        let mut row = serde_json::json!({"height":n,"id":hex(&id),"producer":h.producer.to_string(),
            "term":h.term,"commit":h.commitNum,"bytes":length});
        if let Some(consensus) = &h.newConsensus {
            let seats = consensus.data.producers();
            let verifier = seats[0].auth.verifier.clone();
            for p in seats {
                let name = p.name.to_string();
                assert!(["prod", "alpha", "bravo", "charlie", "delta"].contains(&name.as_str()));
                assert!(p.finality.is_none());
                assert_eq!(p.auth.verifier, verifier);
                let expected = std::fs::read(format!("run/proof/{name}.spki")).unwrap();
                assert!(p.auth.rawData.to_vec() == expected);
                claims.insert(name, p.auth.clone());
            }
            row["set"] =
                serde_json::json!(seats.iter().map(|p| p.name.to_string()).collect::<Vec<_>>());
            row["policy"] = serde_json::json!(hex(&psibase::sha256(&psio::to_pssz(consensus))));
        }
        if let Some(data) = signed.auxConsensusData.as_ref() {
            let cert: BlockConfirm = psio::from_pssz(data).unwrap();
            assert_eq!(psio::to_pssz(&cert), *data);
            let check = |proof: &ProducerConfirm| {
                let name = proof.producer.to_string();
                let claim = &claims[&name];
                let message = CommitMessage {
                    block_id: ids[&cert.blockNum],
                    producer: proof.producer,
                    signer: claim.clone(),
                };
                NativeEcdsaVerifier
                    .exec_verify_proof(
                        &psibase::sha256(&signature_preimage(&message)),
                        claim,
                        &proof.signature,
                    )
                    .unwrap();
                name
            };
            row["proof"] = serde_json::json!({"for":cert.blockNum,"bytes":data.len(),
                "commits":cert.commits.iter().map(check).collect::<Vec<_>>(),
                "next":cert.nextCommits.as_ref().map(|v|v.iter().map(check).collect::<Vec<_>>())});
        }
        println!("{}", row);
    }
}
