import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { analyticsPage } from '../lib/analyticsPath';

export function useGA4PageView() {
    const location = useLocation();

    useEffect(() => {
        if (typeof window.gtag !== 'function') return;

        // 網址一律先經過 analyticsPage 去識別化：不帶 # 之後的訂單憑證，
        // 付款、物流追蹤等私人頁面也不帶查詢字串（訂單編號、交易編號）。
        const page = analyticsPage({
            origin: window.location.origin,
            pathname: location.pathname,
            search: location.search,
        });

        // 先覆寫 page_location，再送 page_view：GA 之後自動送出的事件（捲動、停留時間、外連點擊…）
        // 沒有指定網址時會自己去讀網址列，覆寫後才不會把原始網址送出去。後台頁面雖然不送 page_view，
        // 自動事件仍然會發生，所以這一步不能跳過。
        window.gtag('set', { page_location: page.page_location });

        if (location.pathname.startsWith('/admin')) return;

        window.gtag('event', 'page_view', {
            page_location: page.page_location,
            page_path: page.page_path,
            page_title: document.title,
        });
    }, [location.pathname, location.search]);
}
