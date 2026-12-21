(() => {
  if (window.WujieLuopanBatch?.version === '1.0.1') return;
  const cache = new Map();
  const parse = text => JSON.parse(text.replace(/"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
    token => /^-?\d{16,}$/.test(token) ? JSON.stringify(token) : token));
  const request = async (url, init = {}) => {
    const response = await fetch(url, { credentials: 'include', ...init });
    if (!response.ok) throw Error('罗盘请求失败：HTTP ' + response.status);
    try { return parse(await response.text()); } catch { throw Error('罗盘未返回数据，请确认登录状态'); }
  };
  window.WujieLuopanBatch = async options => {
    const { productId, beginDate, endDate } = options;
    if (!/^\d{16,22}$/.test(productId)) throw Error('商品ID错误');
    const cursor = { ...(options.cursor || { page: 1, index: 0 }) };
    const excluded = new Set(options.excludeIds || []), items = [];
    let exhausted = false;
    for (let pages = 0; pages < 30 && items.length < 20; pages++) {
      const query = new URLSearchParams({ product_id: productId, saleType: '0', source_entrance: 'video', date_type: '21',
        begin_date: beginDate, end_date: endDate, activity_id: '', index_selected: 'pay_amt,pay_ucnt,dh_product_click_ratio_uv,pay_cnt,pay_combo_cnt',
        page_no: String(cursor.page), page_size: '10', sort_field: 'pay_amt', is_asc: 'false' });
      const data = await request('/compass_api/shop/product/compete_product_detail/flow_source/flow_more?' + query);
      if ((data.st !== undefined && data.st !== 0) || !Array.isArray(data.data)) throw Error('罗盘榜单读取失败：' + (data.msg || '请确认罗盘账号权限') + (data.st ? '（' + data.st + '）' : ''));
      const rows = data.data;
      if (!rows.length) { exhausted = true; break; }
      while (cursor.index < rows.length && items.length < 20) {
        const batch = rows.slice(cursor.index, cursor.index + Math.min(3, 20 - items.length));
        const results = await Promise.all(batch.map(async row => {
          const base = row.base_info?.video_base_info || {};
          const ref = base.video_ref;
          let id = base.video_id;
          if (!id && ref) {
            if (!cache.has(ref)) {
              const result = await request('/compass_api/shop/common/market/entity_by_ref', { method: 'POST',
                headers: { 'Content-Type': 'application/json', 'x-secsdk-csrf-token': 'DOWNGRADE' }, body: JSON.stringify({ ref, access_type: 1 }) });
              const value = result.entity?.video?.video_id;
              if (!value) throw Error(result.st === 100011 || result.remaining_cnt === 0 ? '罗盘视频解析次数已用尽，本批进度未前移' : ('罗盘视频解析失败：' + (result.msg || '请重试本批') + '（' + result.st + '）'));
              cache.set(ref, value);
            }
            id = cache.get(ref);
          }
          if ((typeof id === 'number' && !Number.isSafeInteger(id)) || !/^[1-9]\d{14,21}$/.test(String(id))) throw Error('视频ID无效，本批进度未前移');
          return { videoId: String(id), title: base.video_title || '' };
        }));
        for (const item of results) if (!excluded.has(item.videoId)) {
          excluded.add(item.videoId); items.push({ ...item, url: 'https://www.douyin.com/video/' + item.videoId });
        }
        cursor.index += batch.length;
      }
      if (cursor.index >= rows.length) {
        exhausted = rows.length < 10;
        cursor.page++; cursor.index = 0;
      }
      if (exhausted) break;
    }
    return { items, cursor, exhausted };
  };
  window.WujieLuopanBatch.version = '1.0.1';
})();
