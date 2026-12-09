import { Navigate, Route, Routes } from 'react-router-dom';
import SessionDetailPage from './SessionDetailPage';
import SessionListPage from './SessionListPage';

/** `/sessions/*`: the list (`/sessions`, `?new=1` opens the create sheet) and one session (`/sessions/:id`). */
export default function SessionsPage() {
  return (
    <Routes>
      <Route index element={<SessionListPage />} />
      <Route path=":id" element={<SessionDetailPage />} />
      <Route path="*" element={<Navigate to="/sessions" replace />} />
    </Routes>
  );
}
