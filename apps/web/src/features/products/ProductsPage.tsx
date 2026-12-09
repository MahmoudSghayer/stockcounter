import { Navigate, Route, Routes } from 'react-router-dom';
import ProductCreatePage from './ProductCreatePage';
import ProductDetailPage from './ProductDetailPage';
import ProductListPage from './ProductListPage';

/** `/products/*`: the list (`/products`), manual creation (`/products/new`) and one product (`/products/:id`). */
export default function ProductsPage() {
  return (
    <Routes>
      <Route index element={<ProductListPage />} />
      <Route path="new" element={<ProductCreatePage />} />
      <Route path=":id" element={<ProductDetailPage />} />
      <Route path="*" element={<Navigate to="/products" replace />} />
    </Routes>
  );
}
