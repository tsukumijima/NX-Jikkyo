"""スレッド取得 API の分割送信時に、コメントの欠落や日時のずれを検出する。"""

from datetime import datetime, timedelta
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch

import httpx2 as httpx
from fastapi import FastAPI
from tortoise import Tortoise


# .env が存在しない環境でも実行できるようにし、Docker で起動したサーバーのログファイルを開かずにルーターを読み込む
with (
    patch.dict(
        'os.environ',
        MYSQL_USER='test',
        MYSQL_PASSWORD='test',
        MYSQL_DATABASE='test',
        NICONICO_OAUTH_CLIENT_ID='test',
        NICONICO_OAUTH_CLIENT_SECRET='test',
    ),
    patch('logging.config.dictConfig'),
):
    from app.constants import JST
    from app.models.comment import (
        Channel,
        Comment,
        CommentResponse,
        Thread,
        ThreadWithCommentsResponse,
    )
    from app.routers.threads import router


class ThreadAPITest(IsolatedAsyncioTestCase):
    """メモリ上の DB でスレッド取得 API のレスポンスを検証する。"""

    async def test_thread_response(self) -> None:
        """空のスレッドからチャンクの境界を超えるまで、全件を一括で JSON 化した結果と比較する。"""

        await Tortoise.init(
            db_url = 'sqlite://:memory:',
            modules = {'models': ['app.models.comment']},
            timezone = 'Asia/Tokyo',
        )
        self.addAsyncCleanup(Tortoise.close_connections)
        await Tortoise.generate_schemas()
        await Channel.create(id=992, name='特設', description='')
        start_at = datetime(2026, 6, 21, 4, tzinfo=JST)
        thread = await Thread.create(
            channel_id = 992,
            start_at = start_at,
            end_at = start_at + timedelta(days=1),
            duration = 86400,
            title = '実況',
            description = '',
        )
        expected = ThreadWithCommentsResponse(
            id = thread.id,
            channel_id = 'jk992',
            start_at = thread.start_at,
            end_at = thread.end_at,
            duration = thread.duration,
            title = thread.title,
            description = thread.description,
            status = 'PAST',
            comments = [],
        )

        app = FastAPI()
        app.include_router(router)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test') as client:
            for count in (0, 1, 1000, 1001):
                # ID に欠番を含め、投稿日時の小数秒と真偽値の組み合わせも変える
                additions: list[Comment] = []
                for number in range(len(expected.comments) + 1, count + 1):
                    comment = CommentResponse(
                        id = number * 2,
                        thread_id = thread.id,
                        no = number,
                        vpos = number * 10,
                        date = start_at + timedelta(microseconds=(number % 2) * 123456),
                        mail = '',
                        user_id = 'user',
                        premium = number % 2 == 0,
                        anonymity = number % 4 < 2,
                        content = '実況😀\n"引用"' if number % 3 else '',
                    )
                    expected.comments.append(comment)
                    additions.append(Comment(**comment.model_dump()))
                if additions:
                    await Comment.bulk_create(additions)

                with self.subTest(count=count):
                    response = await client.get(f'/api/v1/threads/{thread.id}')
                    self.assertEqual(response.status_code, 200)
                    self.assertEqual(response.content, expected.model_dump_json().encode('utf-8'))
