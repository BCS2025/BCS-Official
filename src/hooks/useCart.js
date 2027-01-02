import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { mergeStoredCart } from '../lib/cartItems';
import { createCartStorage } from '../lib/cartStorage';

export function useCart() {
    const navigate = useNavigate();

    const [storage] = useState(() => createCartStorage());
    const [cart, setCart] = useState(() => storage.read() ?? []);

    useEffect(() => { storage.save(cart); }, [cart, storage]);

    // 客人可能同時開著兩個分頁：一個分頁結帳或修改購物車後，另一個也要跟著更新，否則同樣的商品會再送出一次。
    // 按「上一頁」由瀏覽器快取還原的畫面同理。
    useEffect(() => {
        const sync = () => {
            const stored = storage.read();
            if (stored) setCart(current => mergeStoredCart(current, stored));
        };
        const onStorage = (event) => { if (event.key === storage.key || event.key === null) sync(); };
        const onPageShow = (event) => { if (event.persisted) sync(); };
        window.addEventListener('storage', onStorage);
        window.addEventListener('pageshow', onPageShow);
        return () => {
            window.removeEventListener('storage', onStorage);
            window.removeEventListener('pageshow', onPageShow);
        };
    }, [storage]);

    const handleAddToCart = (item, products) => {
        let newCart = [...cart];

        // Updating an existing item by ID
        const existingIdIndex = cart.findIndex(i => i._id === item._id);
        if (existingIdIndex >= 0) {
            newCart[existingIdIndex] = item;
            setCart(newCart);
            alert('已加入購物車！');
            return;
        }

        // 對稿商品永不合併：每筆對應獨立檔案/客製內容，避免後台處理混淆
        const productMeta = products?.find(p => p.id === item.productId);
        if (productMeta?.needsProof) {
            newCart.push(item);
            setCart(newCart);
            alert('已加入購物車！');
            return;
        }

        // Adding new item — check for identical config to merge
        const identicalIndex = cart.findIndex(i => {
            if (i.productId !== item.productId) return false;
            const keysToIgnore = ['_id', 'quantity', 'price', 'productName'];
            const allKeys = new Set([...Object.keys(i), ...Object.keys(item)]);
            for (const key of allKeys) {
                if (keysToIgnore.includes(key)) continue;
                if (i[key] !== item[key]) return false;
            }
            return true;
        });

        if (identicalIndex >= 0) {
            const existingItem = newCart[identicalIndex];
            const newQuantity = Number(existingItem.quantity) + Number(item.quantity);
            const product = products?.find(p => p.id === item.productId);
            const newPrice = product
                ? product.calculatePrice(item, newQuantity)
                : existingItem.price;
            newCart[identicalIndex] = { ...existingItem, quantity: newQuantity, price: newPrice };
        } else {
            newCart.push(item);
        }

        setCart(newCart);
        alert('已加入購物車！');
    };

    const handleEditItem = (item) => {
        navigate(`/product/${item.productId}`, { state: { editingItem: item } });
    };

    const handleDeleteItem = (id) => {
        if (confirm('確定要刪除此項目嗎？')) {
            setCart(prev => prev.filter(i => i._id !== id));
        }
    };

    return { cart, setCart, handleAddToCart, handleEditItem, handleDeleteItem };
}
