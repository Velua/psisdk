// Runtime smoke test for the linked, offline supplement.
fn main() {
    use sha1::Digest;
    assert_eq!(sha1::Sha1::digest([]).len(), 20);
    assert_eq!(sha3::Sha3_256::digest([]).len(), 32);
    assert_eq!(hex::encode([0x41, 0x42]), "4142");
    assert_eq!(bip32::ChildNumber::new(1, false).unwrap().index(), 1);
    let _: bitcoin::secp256k1::Secp256k1<bitcoin::secp256k1::VerifyOnly> =
        secp256k1::Secp256k1::verification_only();
    assert_eq!(bitcoin::Amount::from_sat(20).to_sat(), 20);
    assert!(blst::min_pk::PublicKey::from_bytes(&[0; 48]).is_err());
    let events = pulldown_cmark::Parser::new("**sample**");
    let mut html = String::new();
    pulldown_cmark::html::push_html(&mut html, events);
    assert!(ammonia::clean(&html).contains("<strong>sample</strong>"));
    let engine = wasmi::Engine::default();
    assert!(wasmi::Module::new(&engine, b"\0asm\x01\0\0\0").is_ok());
}
