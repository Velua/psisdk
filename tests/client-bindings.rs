extern crate psibase_client_plugin as plugin;
extern crate nft_client_api as nft;
extern crate tokens_client_api as tokens;
extern crate client_picture as picture;

// This signature ties both the request and the result to the direct runtime.
#[allow(dead_code)]
async fn offers<T: nft::ApiHandler>(api: &T, page: plugin::Page)
    -> plugin::Result<plugin::Connection<nft::Offer>>
{
    api.offers(page).await
}

fn main() {
    let msg = plugin::Incoming {
        from: "test".into(),
        method: "not_a_picture_event".into(),
        body: vec![],
    };
    let reply: Option<plugin::Result<Vec<u8>>> = picture::host_message(&msg);
    assert!(reply.is_none());
    let rows: plugin::Connection<tokens::Activity> = tokens::TokenHistory::default().rows;
    assert!(rows.edges.is_empty());
    let query = nft::api::args::offers { page: plugin::Page::first(2) };
    assert_eq!(query.page.first, Some(2));
    assert_eq!(tokens::SERVICE, "tokens");
    assert_eq!(nft::SERVICE, "nft");
}
