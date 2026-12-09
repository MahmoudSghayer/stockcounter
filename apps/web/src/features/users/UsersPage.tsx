import { Route, Routes } from 'react-router-dom';
import { UserDetailPage } from './UserDetailPage';
import { UserListPage } from './UserListPage';

/**
 * User management (admin only, mounted at `/users/*` by app/router.tsx):
 * the list with "new user", and one user's page (edit, reset password, activate / deactivate, login history, devices).
 */
export default function UsersPage() {
  return (
    <Routes>
      <Route index element={<UserListPage />} />
      <Route path=":id" element={<UserDetailPage />} />
      <Route path="*" element={<UserListPage />} />
    </Routes>
  );
}
